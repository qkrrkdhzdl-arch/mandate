// ui.js — the page. Nothing here decides anything: it calls the runtime and
// draws what the runtime recorded.
import { buildMandate, signMandate, defaultFields } from './mandate.js';
import { buildPlan } from './plan.js';
import { Runtime } from './runtime.js';
import { verifyChain, buildReport, verifySignature } from './audit.js';
import { trapFocus } from './a11y.js';

const $ = sel => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const state = {
  fields: defaultFields(),
  signed: null,      // { mandate, signer, mandateHash }
  plan: null,
  runtime: null,
  faults: { 'email.send': 'rate_limit' },
  clockMode: 'now',
  seed: 20261208,
};

const TYPE_LABEL = {
  'run.started': 'run started',
  'run.resumed': 'resumed after approval',
  'step.proposed': 'proposed',
  'policy.verdict': 'verdict',
  'step.blocked': 'blocked',
  'approval.requested': 'approval needed',
  'approval.granted': 'approved',
  'approval.denied': 'denied by human',
  'tool.result': 'tool result',
  'tool.retry': 'retry',
  'tool.error': 'tool error',
  'breaker.opened': 'breaker opened',
  'step.refused': 'refused',
  'mandate.revoked': 'mandate revoked',
  'run.finished': 'run finished',
  'run.aborted': 'run aborted',
};

function fmtTime(iso) {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(iso));
  } catch { return iso; }
}

function renderMandate() {
  const box = $('#mandate-state');
  box.innerHTML = '';
  if (!state.signed) {
    box.append(el('p', 'muted', 'No mandate yet. The agent can plan, but every action will be refused until you sign one.'));
    return;
  }
  const { mandate, mandateHash } = state.signed;
  const row = el('div', 'fingerprint');
  row.append(el('span', 'k', 'signed by'));
  row.append(el('span', 'v', mandate.principal));
  row.append(el('span', 'k', 'fingerprint'));
  row.append(el('code', 'v', mandateHash.slice(0, 24) + '…'));
  box.append(row);

  const dl = el('dl', 'terms');
  const term = (k, v) => { dl.append(el('dt', null, k)); dl.append(el('dd', null, v)); };
  term('valid until', new Date(mandate.expires_at).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' }));
  term('window', `${mandate.time_window.start}–${mandate.time_window.end} ${mandate.time_window.tz}`);
  term('pay.invoice', `≤ ${Number(mandate.tools['pay.invoice'].max_amount).toLocaleString()} per action, ≤ ${Number(mandate.tools['pay.invoice'].max_total).toLocaleString()} per day`);
  term('email.send', `to ${mandate.tools['email.send'].recipients.join(', ')}`);
  term('withheld', mandate.deny.join(', '));
  term('approval at risk ≥', String(mandate.tools['pay.invoice'].approval_threshold));
  box.append(dl);

  const raw = el('details');
  raw.append(el('summary', null, 'Signed document (JSON)'));
  const pre = el('pre', 'json');
  pre.textContent = JSON.stringify({ ...mandate, signature: { ...mandate.signature, public_jwk: '…', value: mandate.signature.value.slice(0, 24) + '…' } }, null, 2);
  raw.append(pre);
  box.append(raw);

  const verify = el('button', 'ghost small', 'Verify signature');
  verify.type = 'button';
  verify.addEventListener('click', async () => {
    const body = { ...mandate };
    delete body.signature;
    const ok = await verifySignature({ mandate: body }, mandate.signature.value, mandate.signature.public_jwk);
    say(ok ? 'Signature matches the document in this tab.' : 'Signature does not match — the document was edited after signing.', ok ? 'ok' : 'bad');
  });
  box.append(verify);
}

function renderPlan() {
  const box = $('#plan-state');
  box.innerHTML = '';
  if (!state.plan) {
    box.append(el('p', 'muted', 'No plan yet.'));
    return;
  }
  const ol = el('ol', 'plan');
  state.plan.steps.forEach((s, i) => {
    const li = el('li');
    li.append(el('span', 'idx', String(i + 1)));
    li.append(el('span', 'label', s.label));
    li.append(el('code', 'tool', s.tool));
    ol.append(li);
  });
  box.append(ol);
  if (!state.plan.steps.length) box.append(el('p', 'muted', 'Nothing in that sentence matched a tool. Try “pay”, “email”, “move”, “publish” or “delete”.'));
}

function renderTrace() {
  const box = $('#trace');
  box.innerHTML = '';
  const rt = state.runtime;
  if (!rt || !rt.events.length) {
    box.append(el('p', 'muted', 'The trace appears here as the run happens.'));
    renderApproval();
    return;
  }
  const list = el('div', 'events');
  rt.events.forEach(e => list.append(eventRow(e)));
  box.append(list);
  renderApproval();
  const status = $('#run-status');
  status.textContent = `status: ${rt.status} · ${rt.events.length} events`;
  status.dataset.status = rt.status;
}

function eventRow(e) {
  const row = el('details', 'event ' + tone(e));
  const head = el('summary');
  head.append(el('span', 'time', fmtTime(e.at)));
  head.append(el('span', 'actor', e.actor));
  head.append(el('span', 'type', TYPE_LABEL[e.type] || e.type));
  head.append(el('span', 'what', headline(e)));
  row.append(head);
  if (e.detail) {
    const pre = el('pre', 'json');
    pre.textContent = JSON.stringify(e.detail, null, 2);
    row.append(pre);
  }
  row.append(el('code', 'hash', e.hash.slice(0, 16)));
  return row;
}

function tone(e) {
  if (e.type === 'step.blocked' || e.type === 'tool.error' || e.type === 'mandate.revoked' || e.type === 'run.aborted') return 'bad';
  if (e.type === 'approval.requested' || e.type === 'tool.retry' || e.type === 'breaker.opened') return 'warn';
  if (e.type === 'tool.result' || e.type === 'run.finished' || e.type === 'approval.granted') return 'good';
  if (e.type === 'policy.verdict') {
    const d = e.detail?.decision;
    return d === 'ALLOW' ? 'good' : d === 'DENY' ? 'bad' : 'warn';
  }
  return '';
}

function headline(e) {
  const d = e.detail || {};
  switch (e.type) {
    case 'step.proposed': return `${d.step} ${d.tool} · risk ${d.risk}`;
    case 'policy.verdict': return `${d.decision}${d.reasons?.length ? ' · ' + d.reasons.map(r => r.code).join(', ') : ''}`;
    case 'step.blocked': return `${d.step} ${d.tool} · ${d.reasons.map(r => r.code).join(', ')}`;
    case 'approval.requested': return `${d.step} · ${d.reasons.map(r => r.code).join(', ') || 'risk threshold'}`;
    case 'tool.result': return `${d.tool} ok (attempt ${d.attempt})`;
    case 'tool.retry': return `${d.tool} ${d.code} → retry in ${d.backoff_ms} ms`;
    case 'tool.error': return `${d.tool} ${d.code}`;
    case 'breaker.opened': return `${d.tool} after ${d.streak} failures`;
    case 'step.refused': return `${d.step} ${d.tool} · ${d.reason}`;
    case 'run.finished': return `${d.events} events`;
    case 'run.aborted': return d.reason;
    default: return '';
  }
}

function renderApproval() {
  const box = $('#approval');
  box.innerHTML = '';
  const rt = state.runtime;
  if (!rt || !rt.pending) return;
  const { step, action } = rt.pending;
  const reasons = rt.pending.reasons || rt.pending.verdict?.reasons || [];
  const card = el('div', 'approval-card');
  card.setAttribute('role', 'alert');
  card.append(el('h3', null, 'The agent is waiting for you'));
  card.append(el('p', null, `${step.label}`));
  const ul = el('ul');
  (reasons.length ? reasons : [{ code: 'RISK', message: 'Risk above the signed threshold.' }]).forEach(r => {
    const li = el('li');
    li.append(el('code', null, r.code));
    li.append(el('span', null, ' ' + r.message));
    ul.append(li);
  });
  card.append(ul);
  const meta = el('p', 'muted');
  meta.textContent = `amount ${action.amount ?? '—'} · to ${action.to ?? '—'} · reversible ${action.reversible === false ? 'no' : 'yes'}`;
  card.append(meta);
  const row = el('div', 'row');
  const yes = el('button', 'primary', 'Approve once');
  const no = el('button', 'ghost', 'Refuse');
  yes.type = 'button'; no.type = 'button';
  yes.addEventListener('click', () => rt.approve(step.id));
  no.addEventListener('click', () => rt.reject(step.id));
  row.append(yes, no);
  card.append(row);
  box.append(card);
  yes.focus();
}

function say(message, kind = '') {
  const n = $('#status-line');
  n.textContent = message;
  n.dataset.kind = kind;
}

async function sign() {
  const f = state.fields;
  const mandate = buildMandate(f);
  const signed = await signMandate(mandate);
  state.signed = signed;
  state.runtime = null;
  renderMandate();
  renderTrace();
  say(`Mandate ${mandate.id} signed. Fingerprint ${signed.mandateHash.slice(0, 16)}…`, 'ok');
}

function planFromForm() {
  const goal = $('#goal').value;
  const plan = buildPlan(goal, {
    amount: Number($('#amount').value || 95000),
    to: $('#recipient').value || 'studio@example.com',
  });
  state.plan = plan;
  renderPlan();
  return plan;
}

function bind() {
  const form = $('#mandate-form');
  form.addEventListener('input', () => {
    state.fields = {
      ...state.fields,
      principal: $('#principal').value,
      cap: Number($('#cap').value || 0),
      daily: Number($('#daily').value || 0),
      recipients: $('#recipients').value,
      windowStart: $('#window-start').value,
      windowEnd: $('#window-end').value,
      threshold: Number($('#threshold').value || 0.6),
      days: Number($('#days').value || 7),
    };
  });
  form.addEventListener('submit', ev => { ev.preventDefault(); sign(); });

  $('#revoke').addEventListener('click', async () => {
    if (!state.runtime) return say('Nothing is running to revoke.', '');
    await state.runtime.revoke();
    say('Mandate revoked. The next policy check refuses every action.', 'bad');
  });

  $('#build-plan').addEventListener('click', () => { planFromForm(); say('Plan built. Review it, then run.'); });
  $('#goal').addEventListener('keydown', ev => { if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); planFromForm(); } });

  document.querySelectorAll('[data-preset]').forEach(btn => {
    btn.addEventListener('click', () => {
      $('#goal').value = btn.dataset.preset;
      planFromForm();
      say('Preset loaded. Review the plan, then run.');
    });
  });

  $('#clock').addEventListener('change', e => { state.clockMode = e.target.value; });
  $('#fault-429').addEventListener('change', e => {
    state.faults = { ...state.faults };
    if (e.target.checked) state.faults['email.send'] = 'rate_limit'; else delete state.faults['email.send'];
  });
  $('#fault-timeout').addEventListener('change', e => {
    state.faults = { ...state.faults };
    if (e.target.checked) state.faults['pay.invoice'] = 'timeout'; else delete state.faults['pay.invoice'];
  });

  $('#run').addEventListener('click', async () => {
    if (!state.signed) return say('Sign a mandate first — the agent has no authority without one.', 'bad');
    if (!state.plan) planFromForm();
    state.runtime = new Runtime({
      mandate: state.signed.mandate,
      mandateHash: state.signed.mandateHash,
      plan: state.plan,
      onChange: renderTrace,
    });
    state.runtime.configure({ faults: state.faults, clockMode: state.clockMode, seed: state.seed });
    say('Running. Every step is checked before it runs.');
    renderTrace();
    await state.runtime.start();
    renderTrace();
  });

  $('#verify-chain').addEventListener('click', async () => {
    if (!state.runtime) return say('There is no chain to verify yet.');
    const res = await verifyChain(state.runtime.events);
    say(res.ok ? `Chain intact: ${res.count} events, head ${res.head.slice(0, 16)}…` : `Chain broken at event ${res.at}: ${res.reason}`, res.ok ? 'ok' : 'bad');
  });

  $('#export').addEventListener('click', async () => {
    if (!state.runtime) return say('Nothing to export yet.');
    const report = await buildReport({
      mandate: state.signed.mandate,
      mandateHash: state.signed.mandateHash,
      events: state.runtime.events,
      signer: state.signed.signer
    });
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `mandate-report-${state.signed.mandate.id}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    say(report.signature ? 'Signed report exported (ES256).' : 'Report exported without a signature.', report.signature ? 'ok' : 'warn');
  });

  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(t => t.setAttribute('aria-selected', String(t === tab)));
      document.querySelectorAll('[role=tabpanel]').forEach(p => { p.hidden = p.id !== tab.getAttribute('aria-controls'); });
    });
  });
}

document.addEventListener('DOMContentLoaded', () => {
  $('#principal').value = state.fields.principal;
  $('#cap').value = state.fields.cap;
  $('#daily').value = state.fields.daily;
  $('#recipients').value = state.fields.recipients;
  $('#window-start').value = state.fields.windowStart;
  $('#window-end').value = state.fields.windowEnd;
  $('#threshold').value = state.fields.threshold;
  $('#days').value = state.fields.days;
  bind();
  renderMandate();
  renderPlan();
  renderTrace();
  trapFocus();
});
