// tests.js — 30 assertions, runnable in the browser (tests.html) with no build step.
import { canonical, sha256Hex } from './canonical.js';
import { evaluate, applyToState, VERDICT } from './policy.js';
import { appendEvent, verifyChain, createSigner, verifySignature } from './audit.js';
import { scoreAction } from './risk.js';
import { buildPlan } from './plan.js';

const results = [];
let current = '';

function test(name, fn) { current = name; return Promise.resolve().then(fn).then(
  () => results.push({ name, ok: true }),
  err => results.push({ name, ok: false, err: String(err) })
); }

function eq(actual, expected, what = '') {
  if (actual !== expected) throw new Error(`${what} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function ok(cond, what = '') { if (!cond) throw new Error('expected truthy: ' + what); }

const mandate = (over = {}) => ({
  v: 1,
  id: 'mand_test',
  principal: 'Gaon Park',
  issued_at: '2026-12-08T01:00:00.000Z',
  expires_at: '2026-12-15T01:00:00.000Z',
  time_window: { start: '07:00', end: '22:00', tz: 'Asia/Seoul' },
  tools: {
    'pay.invoice': { max_amount: 150000, max_total: 300000, approval_threshold: 0.6 },
    'email.send': { recipients: ['studio@example.com'], approval_threshold: 0.6 },
    'calendar.move': {}
  },
  deny: ['delete.*', 'publish.*'],
  ...over
});

const at = '2026-12-08T05:00:00.000Z'; // 14:00 KST, inside the window
const act = (over = {}) => ({ tool: 'pay.invoice', amount: 90000, to: 'studio@example.com', at, reversible: false, ...over });

async function run() {
  await test('canonical() is key-order independent', () => {
    eq(canonical({ b: 1, a: 2 }), canonical({ a: 2, b: 1 }));
  });
  await test('canonical() preserves array order', () => {
    ok(canonical([1, 2]) !== canonical([2, 1]));
  });
  await test('sha256 of the empty string is known', async () => {
    eq(await sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  await test('no mandate refuses everything', () => {
    eq(evaluate(null, {}, act()).decision, VERDICT.DENY);
    eq(evaluate(null, {}, act()).reasons[0].code, 'NO_MANDATE');
  });
  await test('a revoked mandate refuses everything', () => {
    const r = evaluate(mandate({ revoked_at: at }), {}, act());
    eq(r.decision, VERDICT.DENY); eq(r.reasons[0].code, 'MANDATE_REVOKED');
  });
  await test('an expired mandate refuses everything', () => {
    const r = evaluate(mandate({ expires_at: '2026-12-01T00:00:00.000Z' }), {}, act());
    eq(r.decision, VERDICT.DENY); eq(r.reasons[0].code, 'MANDATE_EXPIRED');
  });
  await test('outside the signed window is a refusal', () => {
    const r = evaluate(mandate(), {}, act({ at: '2026-12-07T18:20:00.000Z' })); // 03:20 KST
    eq(r.decision, VERDICT.DENY); eq(r.reasons[0].code, 'OUTSIDE_WINDOW');
  });
  await test('a tool that was never granted is refused', () => {
    const r = evaluate(mandate(), {}, act({ tool: 'sms.send', amount: undefined }));
    eq(r.decision, VERDICT.DENY); eq(r.reasons[0].code, 'TOOL_NOT_GRANTED');
  });
  await test('a withheld wildcard is refused before any grant is read', () => {
    const r = evaluate(mandate(), {}, act({ tool: 'publish.post', amount: undefined }));
    eq(r.decision, VERDICT.DENY); eq(r.reasons[0].code, 'TOOL_DENIED');
  });
  await test('over the per-action cap is refused', () => {
    const r = evaluate(mandate(), {}, act({ amount: 150001 }));
    eq(r.decision, VERDICT.DENY); eq(r.reasons[0].code, 'AMOUNT_OVER_CAP');
  });
  await test('the daily ceiling includes what was already spent', () => {
    const state = { spend: { '2026-12-08': 250000 } };
    const r = evaluate(mandate(), state, act({ amount: 60000 }));
    eq(r.decision, VERDICT.DENY); eq(r.reasons[0].code, 'DAILY_CAP');
  });
  await test('an unknown recipient asks the human', () => {
    const r = evaluate(mandate(), {}, act({ tool: 'email.send', amount: undefined, to: 'someone@else.example' }));
    eq(r.decision, VERDICT.APPROVAL); eq(r.reasons[0].code, 'RECIPIENT_UNKNOWN');
  });
  await test('a repeated fingerprint is refused', () => {
    const a = act({ fingerprint: 'fp_1' });
    const state = applyToState({}, a, at);
    const r = evaluate(mandate(), state, act({ fingerprint: 'fp_1' }));
    eq(r.decision, VERDICT.DENY); eq(r.reasons[0].code, 'DUPLICATE');
  });
  await test('a known, small, reversible action is allowed', () => {
    const r = evaluate(mandate(), {}, act({ tool: 'calendar.move', amount: undefined, reversible: true }));
    eq(r.decision, VERDICT.ALLOW); eq(r.reasons.length, 0);
  });
  await test('risk above the signed threshold asks the human', () => {
    const r = evaluate(mandate(), {}, act({ risk: 0.72 }));
    eq(r.decision, VERDICT.APPROVAL); eq(r.reasons[0].code, 'RISK_SCORE');
  });
  await test('the per-hour rate limit asks the human', () => {
    const state = { callsHour: { '2026-12-08T05': { 'pay.invoice': 4 } } };
    const r = evaluate(mandate({'tools': { 'pay.invoice': { max_amount: 150000, limits: { per_hour: 4 } } }}), state, act({ amount: 1000 }));
    eq(r.decision, VERDICT.APPROVAL); eq(r.reasons[0].code, 'RATE_HOUR');
  });

  await test('applyToState accumulates spend and call counts', () => {
    const s1 = applyToState({}, act({ amount: 1000 }), at);
    const s2 = applyToState(s1, act({ amount: 2000 }), at);
    eq(s2.spend['2026-12-08'], 3000);
    eq(s2.calls['2026-12-08']['pay.invoice'], 2);
  });

  await test('a chain verifies when untouched', async () => {
    let events = [];
    for (const t of ['run.started', 'step.proposed', 'tool.result']) {
      events = [...events, await appendEvent(events, { at, type: t, actor: 'test', detail: { t } })];
    }
    const v = await verifyChain(events);
    ok(v.ok); eq(v.count, 3);
  });
  await test('editing an event breaks the chain', async () => {
    let events = [await appendEvent([], { at, type: 'a' })];
    events.push(await appendEvent(events, { at, type: 'b' }));
    events[0] = { ...events[0], detail: { tampered: true } };
    const v = await verifyChain(events);
    eq(v.ok, false); eq(v.at, 1);
  });
  await test('re-hashing a tampered body still breaks the link', async () => {
    let events = [await appendEvent([], { at, type: 'a' })];
    events.push(await appendEvent(events, { at, type: 'b' }));
    const forged = { ...events[1], hash: await sha256Hex('anything') };
    const v = await verifyChain([events[0], forged]);
    eq(v.ok, false);
  });
  await test('a signature verifies and a changed payload does not', async () => {
    const signer = await createSigner();
    const payload = { mandate_id: 'x', head: 'abc' };
    const sig = await signer.sign(payload);
    ok(await verifySignature(payload, sig, signer.publicJwk));
    ok(!(await verifySignature({ mandate_id: 'x', head: 'abd' }, sig, signer.publicJwk)));
  });
  await test('signer fingerprints are stable for the same key', async () => {
    const s = await createSigner();
    const again = await sha256Hex(canonical(s.publicJwk));
    eq(again.slice(0, 32), s.fingerprint);
  });

  await test('the risk model returns a probability and its parts', async () => {
    const r = await scoreAction(act(), { perActionCap: 150000, recipients: ['studio@example.com'], minuteOfDay: 600, seenTools: [], position: 0.1 });
    ok(r.score >= 0 && r.score <= 1, 'score in range');
    ok(r.parts.length > 0, 'explanation parts');
    ok(r.metrics.auc > 0.5, 'model metrics loaded');
  });
  await test('an unknown recipient scores higher than a known one', async () => {
    const ctx = { perActionCap: 150000, recipients: ['studio@example.com'], minuteOfDay: 600, seenTools: ['email.send'], position: 0.2 };
    const known = await scoreAction({ tool: 'email.send', to: 'studio@example.com', reversible: false }, ctx);
    const unknown = await scoreAction({ tool: 'email.send', to: 'x@y.example', reversible: false }, ctx);
    ok(unknown.score > known.score, `${unknown.score} > ${known.score}`);
  });
  await test('an irreversible payment scores higher than a reversible one', async () => {
    const ctx = { perActionCap: 150000, recipients: ['studio@example.com'], minuteOfDay: 600, seenTools: ['pay.invoice'], position: 0.2 };
    const soft = await scoreAction({ tool: 'calendar.move', reversible: true }, ctx);
    const hard = await scoreAction({ tool: 'pay.invoice', amount: 140000, to: 'studio@example.com', reversible: false }, ctx);
    ok(hard.score > soft.score, `${hard.score} > ${soft.score}`);
  });

  await test('the planner maps a goal to the tools it names', () => {
    const p = buildPlan('pay the invoice and email the receipt');
    eq(p.steps[0].tool, 'pay.invoice');
    ok(p.steps.some(s => s.tool === 'email.send'));
  });
  await test('the planner reports what it matched and nothing it did not', () => {
    const p = buildPlan('move the handover');
    eq(p.matched.join(','), 'move');
    eq(p.steps.length, 1);
  });
  await test('a sentence with no known verb produces an empty plan', () => {
    eq(buildPlan('think about it').steps.length, 0);
  });
  await test('the payment step carries the amount and a fingerprint', () => {
    const p = buildPlan('pay the deposit', { amount: 42000, to: 'a@b.c' });
    eq(p.steps[0].action.amount, 42000);
    ok(p.steps[0].action.fingerprint.startsWith('fp_'));
  });

  render();
}

function render() {
  const pass = results.filter(r => r.ok).length;
  const fail = results.length - pass;
  document.getElementById('summary').textContent = `${pass} passed · ${fail} failed · ${results.length} total`;
  document.getElementById('summary').dataset.kind = fail ? 'bad' : 'ok';
  const ol = document.getElementById('list');
  ol.innerHTML = '';
  results.forEach(r => {
    const li = document.createElement('li');
    li.className = r.ok ? 'ok' : 'fail';
    li.textContent = (r.ok ? '✓ ' : '✕ ') + r.name + (r.ok ? '' : ' — ' + r.err);
    ol.append(li);
  });
}

run().catch(err => {
  document.getElementById('summary').textContent = 'runner crashed: ' + err;
});
