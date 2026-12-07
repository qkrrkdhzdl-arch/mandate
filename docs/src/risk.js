// risk.js — a small trained model, and the reason it is allowed to exist here.
//
// The model only ever *adds* friction: it can push a step to "needs approval".
// It can never turn a DENY into an ALLOW, because policy.js runs first and
// returns before any score is consulted. Swap it out or delete it and the
// mandate still holds.

import { loadModel } from './model.js';

const features = (action, ctx) => {
  const ratio = action.amount && ctx.perActionCap ? Math.min(action.amount / ctx.perActionCap, 1.4) : 0;
  const amountLog = action.amount ? Math.min(Math.log1p(action.amount) / 15, 1.2) : 0;
  const mins = ctx.minuteOfDay ?? 12 * 60;
  const offHours = mins < 7 * 60 || mins > 22 * 60 ? 1 : 0;
  const unknown = action.to && ctx.recipients.length
    ? (ctx.recipients.includes(String(action.to).toLowerCase()) ? 0 : 1)
    : 0;
  return {
    is_payment: action.amount ? 1 : 0,
    amount_ratio: ratio,
    amount_log: amountLog,
    unknown_recipient: unknown,
    irreversible: action.reversible === false ? 1 : 0,
    off_hours: offHours,
    first_use: ctx.seenTools.includes(action.tool) ? 0 : 1,
    plan_position: ctx.position ?? 0,
    is_outbound: ['email.send', 'publish.post', 'sms.send'].includes(action.tool) ? 1 : 0,
  };
};

export async function scoreAction(action, ctx) {
  const model = await loadModel();
  const x = features(action, ctx);
  let z = model.bias;
  const parts = [];
  model.feature_order.forEach((name, i) => {
    const contribution = model.weights[i] * x[name];
    z += contribution;
    if (Math.abs(contribution) > 0.01) {
      parts.push({ feature: name, value: Number(x[name].toFixed(3)), weight: model.weights[i], contribution: Number(contribution.toFixed(3)) });
    }
  });
  const p = 1 / (1 + Math.exp(-z));
  parts.sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution));
  return { score: Number(p.toFixed(4)), parts, modelVersion: model.version, metrics: model.metrics };
}
