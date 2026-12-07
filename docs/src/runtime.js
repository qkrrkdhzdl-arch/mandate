// runtime.js — the orchestrator: one queue, one ledger, one chain.
//
// Deliberate choices a reviewer can check:
//   * policy is consulted before the tool, never after;
//   * a step that needs approval stops the queue instead of continuing past it;
//   * retries are bounded and the backoff is visible in the log;
//   * after two consecutive tool failures the breaker opens and later calls to
//     that tool are refused without touching it;
//   * every state change is written through the hash chain, and the run is
//     persisted so a reload resumes the same run rather than starting over.

import { evaluate, applyToState, VERDICT } from './policy.js';
import { scoreAction } from './risk.js';
import { TOOLS, makeRng } from './tools.js';
import { appendEvent } from './audit.js';

const STORE_KEY = 'mandate.run.v1';
const BACKOFF = [200, 450, 900];

export class Runtime {
  constructor({ mandate, mandateHash, plan, onChange = () => {} }) {
    this.mandate = mandate;
    this.mandateHash = mandateHash;
    this.plan = plan;
    this.onChange = onChange;
    this.events = [];
    this.ledger = {};
    this.status = 'idle';
    this.cursor = 0;
    this.pending = null;
    this.faults = {};
    this.rng = makeRng(20261208);
    this.clockMode = 'now';
    this.seenTools = [];
    this.failStreak = {};
    this.breaker = {};
    this.seed = 20261208;
  }

  now() {
    if (this.clockMode === 'demo') {
      const d = new Date();
      d.setHours(14, 20, 0, 0);
      return d.toISOString();
    }
    if (this.clockMode === 'early') {
      const d = new Date();
      d.setHours(3, 20, 0, 0);
      return d.toISOString();
    }
    if (this.clockMode === 'late') {
      const d = new Date(this.mandate?.expires_at || Date.now());
      d.setMinutes(d.getMinutes() + 60);
      return d.toISOString();
    }
    return new Date().toISOString();
  }

  minuteOfDay() {
    const d = new Date(this.now());
    return d.getHours() * 60 + d.getMinutes();
  }

  configure({ faults, clockMode, seed }) {
    if (faults) this.faults = faults;
    if (clockMode) this.clockMode = clockMode;
    if (seed) { this.seed = seed; this.rng = makeRng(seed); }
  }

  ctxFor(step, index) {
    const grant = this.mandate?.tools?.[step.tool] || this.mandate?.tools?.[step.tool.split('.')[0] + '.*'] || {};
    const recipients = (grant.recipients || []).map(r => String(r).toLowerCase());
    return {
      perActionCap: grant.max_amount,
      recipients,
      minuteOfDay: this.minuteOfDay(),
      seenTools: this.seenTools,
      position: this.plan.steps.length ? index / this.plan.steps.length : 0,
    };
  }

  async log(type, detail, actor = 'system') {
    const e = await appendEvent(this.events, { at: this.now(), type, actor, detail });
    this.events.push(e);
    this.persist();
    this.onChange(this);
    return e;
  }

  persist() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        mandateId: this.mandate?.id,
        events: this.events,
        ledger: this.ledger,
        status: this.status,
        cursor: this.cursor
      }));
    } catch (_) { /* storage full or blocked: the run still works in memory */ }
  }

  async start() {
    if (this.status === 'running' || this.status === 'waiting') return;
    this.status = 'running';
    await this.log(this.events.length ? 'run.resumed' : 'run.started', {
      goal: this.plan.goal,
      steps: this.plan.steps.length,
      matched: this.plan.matched,
      faults: this.faults,
      clock: this.clockMode
    }, 'orchestrator');

    for (let i = this.cursor; i < this.plan.steps.length; i++) {
      this.cursor = i;
      const step = this.plan.steps[i];
      const ctx = this.ctxFor(step, i);

      if (this.breaker[step.tool]) {
        await this.log('step.refused', { step: step.id, tool: step.tool, reason: 'CIRCUIT_OPEN', note: 'The breaker is open for this tool; the agent does not retry into a failing dependency.' }, 'sentinel');
        continue;
      }

      if (this.mandate?.revoked_at) {
        await this.log('run.aborted', { reason: 'MANDATE_REVOKED', at_step: step.id }, 'sentinel');
        this.status = 'aborted';
        this.persist(); this.onChange(this);
        return;
      }

      const risk = await scoreAction(step.action, ctx);
      const action = { ...step.action, at: this.now(), risk: risk.score };
      await this.log('step.proposed', {
        step: step.id, tool: step.tool, label: step.label,
        params: summarise(step.action), risk: risk.score, risk_parts: risk.parts, model: risk.modelVersion
      }, 'agent');

      const verdict = evaluate(this.mandate, this.ledger, action);
      await this.log('policy.verdict', {
        step: step.id, decision: verdict.decision, reasons: verdict.reasons
      }, 'sentinel');

      if (verdict.decision === VERDICT.DENY) {
        await this.log('step.blocked', { step: step.id, tool: step.tool, reasons: verdict.reasons }, 'sentinel');
        continue;
      }

      if (verdict.decision === VERDICT.APPROVAL) {
        this.status = 'waiting';
        this.pending = { step, action, verdict, reasons: verdict.reasons, index: i };
        await this.log('approval.requested', { step: step.id, tool: step.tool, reasons: verdict.reasons }, 'sentinel');
        this.persist(); this.onChange(this);
        return; // resumed by approve()/deny()
      }

      const outcome = await this.execute(step, action);
      if (outcome === 'abort') return;
    }

    this.status = 'done';
    const chainable = this.events.length;
    await this.log('run.finished', { events: chainable + 1, blocked: this.events.filter(e => e.type === 'step.blocked').length }, 'orchestrator');
  }

  async execute(step, action) {
    for (let attempt = 0; attempt <= BACKOFF.length; attempt++) {
      try {
        const result = await TOOLS[step.tool].run(action, {
          faults: this.faults, rng: this.rng, now: () => this.now(), attempt
        });
        this.ledger = applyToState(this.ledger, action, action.at);
        if (!this.seenTools.includes(step.tool)) this.seenTools.push(step.tool);
        this.failStreak[step.tool] = 0;
        await this.log('tool.result', { step: step.id, tool: step.tool, ok: true, attempt: attempt + 1, result }, 'executor');
        return 'ok';
      } catch (err) {
        const retryable = ['RATE_LIMITED', 'TIMEOUT'].includes(err.code);
        this.failStreak[step.tool] = (this.failStreak[step.tool] || 0) + 1;
        const willRetry = retryable && attempt < BACKOFF.length;
        await this.log(willRetry ? 'tool.retry' : 'tool.error', {
          step: step.id, tool: step.tool, code: err.code, message: err.message,
          attempt: attempt + 1, backoff_ms: willRetry ? BACKOFF[attempt] : null
        }, 'executor');
        if (!willRetry) {
          if (this.failStreak[step.tool] >= 2) {
            this.breaker[step.tool] = true;
            await this.log('breaker.opened', { tool: step.tool, streak: this.failStreak[step.tool] }, 'sentinel');
          }
          return 'failed';
        }
        await new Promise(r => setTimeout(r, BACKOFF[attempt]));
      }
    }
  }

  async approve(stepId) {
    if (!this.pending || this.pending.step.id !== stepId) return;
    const { step, action } = this.pending;
    await this.log('approval.granted', { step: step.id, by: 'principal' }, 'human');
    this.pending = null;
    await this.execute(step, action);
    this.status = 'idle'; // start() refuses to run while the status says it is already running
    this.cursor = this.cursor + 1;
    await this.start();
  }

  async reject(stepId) {
    if (!this.pending || this.pending.step.id !== stepId) return;
    const { step } = this.pending;
    await this.log('approval.denied', { step: step.id, by: 'principal' }, 'human');
    this.pending = null;
    this.status = 'idle'; // start() refuses to run while the status says it is already running
    this.cursor = this.cursor + 1;
    await this.start();
  }

  async revoke(reason = 'principal withdrew the mandate') {
    this.mandate = { ...this.mandate, revoked_at: this.now() };
    await this.log('mandate.revoked', { reason }, 'human');
    if (this.status === 'running') this.status = 'aborted';
    this.persist(); this.onChange(this);
  }
}

function summarise(action) {
  const out = {};
  for (const [k, v] of Object.entries(action)) {
    if (['tool', 'memo', 'body', 'subject'].includes(k)) continue;
    out[k] = v;
  }
  return out;
}
