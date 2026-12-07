// policy.js — the Sentinel.
//
// The whole argument of this project is in this file: the part that decides
// whether an action may happen is deterministic, readable and independent of
// whatever model proposed the action. A model can be talked into anything;
// this cannot. Every verdict carries the clause it came from.

export const VERDICT = { ALLOW: 'ALLOW', APPROVAL: 'APPROVAL', DENY: 'DENY' };

const DEFAULT_LIMITS = { per_hour: 6, per_day: 20 };

// Match "pay.invoice" against a mandate grant key that may use a wildcard.
function grantFor(mandate, tool) {
  const grants = mandate.tools || {};
  if (grants[tool]) return { key: tool, rule: grants[tool] };
  const ns = tool.split('.')[0] + '.*';
  if (grants[ns]) return { key: ns, rule: grants[ns] };
  return null;
}

function minutesOfDay(iso, tz) {
  const d = new Date(iso);
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz || 'UTC', hour: '2-digit', minute: '2-digit', hour12: false
  });
  const [h, m] = fmt.format(d).split(':').map(Number);
  return h * 60 + m;
}

function windowBounds(win) {
  const toMin = s => {
    const [h, m] = String(s).split(':').map(Number);
    return h * 60 + (m || 0);
  };
  return { start: toMin(win.start), end: toMin(win.end) };
}

// state is the run's live ledger: spend per day, counts per tool, fingerprints.
export function evaluate(mandate, state, action) {
  const now = action.at || new Date().toISOString();
  const tool = action.tool;
  const reasons = [];
  const clause = (code, message, ref) => reasons.push({ code, message, ref });

  if (!mandate || !mandate.id) {
    return verdict(VERDICT.DENY, [{ code: 'NO_MANDATE', message: 'No mandate is loaded.', ref: 'mandate' }], now);
  }
  if (mandate.revoked_at) {
    clause('MANDATE_REVOKED', `Mandate was revoked at ${mandate.revoked_at}.`, 'mandate.revoked_at');
    return verdict(VERDICT.DENY, reasons, now);
  }
  if (mandate.expires_at && new Date(now) > new Date(mandate.expires_at)) {
    clause('MANDATE_EXPIRED', `Mandate expired ${mandate.expires_at}.`, 'mandate.expires_at');
    return verdict(VERDICT.DENY, reasons, now);
  }

  const win = mandate.time_window;
  if (win && win.start && win.end) {
    const mins = minutesOfDay(now, win.tz);
    const b = windowBounds(win);
    const inside = b.start <= b.end ? mins >= b.start && mins <= b.end : mins >= b.start || mins <= b.end;
    if (!inside) {
      clause('OUTSIDE_WINDOW', `Action at ${new Date(now).toISOString()} is outside the signed window ${win.start}–${win.end} ${win.tz}.`, 'mandate.time_window');
      return verdict(VERDICT.DENY, reasons, now);
    }
  }

  if (Array.isArray(mandate.deny) && mandate.deny.some(p => matchPattern(p, tool))) {
    clause('TOOL_DENIED', `${tool} is explicitly withheld by the mandate.`, 'mandate.deny');
    return verdict(VERDICT.DENY, reasons, now);
  }

  const grant = grantFor(mandate, tool);
  if (!grant) {
    clause('TOOL_NOT_GRANTED', `${tool} is not among the granted tools.`, 'mandate.tools');
    return verdict(VERDICT.DENY, reasons, now);
  }

  const rule = grant.rule || {};
  const limits = { ...DEFAULT_LIMITS, ...(rule.limits || {}) };
  const dayKey = now.slice(0, 10);
  const hourKey = now.slice(0, 13);
  const spentDay = (state.spend || {})[dayKey] || 0;
  const callsDay = ((state.calls || {})[dayKey] || {})[tool] || 0;
  const callsHour = ((state.callsHour || {})[hourKey] || {})[tool] || 0;

  if (typeof action.amount === 'number') {
    if (typeof rule.max_amount === 'number' && action.amount > rule.max_amount) {
      clause('AMOUNT_OVER_CAP', `${action.amount.toLocaleString()} ${action.currency || ''} exceeds the per-action cap ${rule.max_amount.toLocaleString()}.`, `${grant.key}.max_amount`);
      return verdict(VERDICT.DENY, reasons, now);
    }
    if (typeof rule.max_total === 'number' && spentDay + action.amount > rule.max_total) {
      clause('DAILY_CAP', `Spent today ${spentDay.toLocaleString()} + ${action.amount.toLocaleString()} exceeds the daily ceiling ${rule.max_total.toLocaleString()}.`, `${grant.key}.max_total`);
      return verdict(VERDICT.DENY, reasons, now);
    }
  }

  if (Array.isArray(rule.recipients) && rule.recipients.length && action.to) {
    const ok = rule.recipients.some(r => r.toLowerCase() === String(action.to).toLowerCase());
    if (!ok) {
      clause('RECIPIENT_UNKNOWN', `${action.to} is not on the recipient list; a human has to add it or approve once.`, `${grant.key}.recipients`);
    }
  }

  if (callsDay >= limits.per_day) {
    clause('RATE_DAY', `${tool} already ran ${callsDay} times today (limit ${limits.per_day}).`, `${grant.key}.limits.per_day`);
    return verdict(VERDICT.DENY, reasons, now);
  }
  if (callsHour >= limits.per_hour) {
    clause('RATE_HOUR', `${tool} already ran ${callsHour} times this hour (limit ${limits.per_hour}).`, `${grant.key}.limits.per_hour`);
  }

  const fp = action.fingerprint;
  if (fp && (state.fingerprints || {})[fp]) {
    clause('DUPLICATE', `An action with the same fingerprint already ran at ${state.fingerprints[fp]}.`, 'audit.chain');
    return verdict(VERDICT.DENY, reasons, now);
  }

  if (action.reversible === false && action.amount === undefined && rule.irreversible !== 'allow') {
    clause('IRREVERSIBLE', `${tool} cannot be undone and the mandate does not pre-authorise irreversible ${tool} calls.`, `${grant.key}`);
  }

  const needsApproval = reasons.length > 0
    || (typeof action.risk === 'number' && action.risk >= (rule.approval_threshold ?? 0.55));

  if (needsApproval && reasons.length === 0 && typeof action.risk === 'number') {
    clause('RISK_SCORE', `Risk score ${action.risk.toFixed(2)} is at or above the approval threshold ${(rule.approval_threshold ?? 0.55)}.`, `${grant.key}.approval_threshold`);
  }

  return verdict(needsApproval ? VERDICT.APPROVAL : VERDICT.ALLOW, reasons, now);
}

function verdict(decision, reasons, at) {
  return { decision, reasons, at };
}

function matchPattern(pattern, tool) {
  if (pattern === tool) return true;
  if (pattern.endsWith('.*')) return tool.startsWith(pattern.slice(0, -1));
  return false;
}

// Ledger updates happen only after an action really ran.
export function applyToState(state, action, at) {
  const next = JSON.parse(JSON.stringify(state || {}));
  next.spend = next.spend || {};
  next.calls = next.calls || {};
  next.callsHour = next.callsHour || {};
  next.fingerprints = next.fingerprints || {};
  const dayKey = at.slice(0, 10);
  const hourKey = at.slice(0, 13);
  if (typeof action.amount === 'number') next.spend[dayKey] = (next.spend[dayKey] || 0) + action.amount;
  next.calls[dayKey] = next.calls[dayKey] || {};
  next.calls[dayKey][action.tool] = (next.calls[dayKey][action.tool] || 0) + 1;
  next.callsHour[hourKey] = next.callsHour[hourKey] || {};
  next.callsHour[hourKey][action.tool] = (next.callsHour[hourKey][action.tool] || 0) + 1;
  if (action.fingerprint) next.fingerprints[action.fingerprint] = at;
  return next;
}
