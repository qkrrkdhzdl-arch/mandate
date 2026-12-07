// tools.js — the tools the agent may call, mocked honestly.
//
// Every tool returns a receipt with an idempotency key, because "did it run
// twice?" is the first question anyone asks about an agent that spends money.
// Failures are injected from a seeded RNG so a judge replaying the demo gets
// the same 429 and the same timeout we did.

import { mulberry32 } from './canonical.js';

const RECEIPTS = new Map();

function receiptFor(action, rng) {
  const key = action.fingerprint || 'fp_' + Math.floor(rng() * 1e9);
  if (RECEIPTS.has(key)) return { ...RECEIPTS.get(key), idempotent: true };
  const r = { receipt: key + '-' + Math.floor(rng() * 1e6).toString(36), idempotency_key: key };
  RECEIPTS.set(key, r);
  return r;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export const TOOLS = {
  'pay.invoice': {
    label: 'Pay an invoice',
    reversible: false,
    async run(action, ctx) {
      const fail = ctx.attempt === 0 ? ctx.faults?.['pay.invoice'] : null;
      if (fail === 'timeout') { await sleep(120); throw toolError('TIMEOUT', 'Bank gateway did not answer within 2000 ms.'); }
      if (fail === 'declined') { await sleep(60); throw toolError('DECLINED', 'Card issuer declined the charge (FDS).'); }
      await sleep(90);
      return { ...receiptFor(action, ctx.rng), paid: action.amount, currency: action.currency || 'KRW', to: action.to, settled_at: ctx.now() };
    }
  },
  'email.send': {
    label: 'Send an email',
    reversible: false,
    async run(action, ctx) {
      // The injected 429 clears on the retry, which is what a rate limit does.
      const fail = ctx.attempt === 0 ? ctx.faults?.['email.send'] : null;
      if (fail === 'rate_limit') { await sleep(50); throw toolError('RATE_LIMITED', '429 Too Many Requests from mail provider.'); }
      await sleep(70);
      return { ...receiptFor(action, ctx.rng), message_id: 'msg_' + Math.floor(ctx.rng() * 1e9).toString(36), to: action.to };
    }
  },
  'calendar.move': {
    label: 'Move a calendar event',
    reversible: true,
    async run(action, ctx) {
      await sleep(60);
      return { ...receiptFor(action, ctx.rng), event: action.event, from: action.from, to: action.to_time };
    }
  },
  'publish.post': {
    label: 'Publish a public post',
    reversible: false,
    async run(action, ctx) {
      await sleep(60);
      return { ...receiptFor(action, ctx.rng), url: 'https://example.com/post/' + Math.floor(ctx.rng() * 1e6).toString(36) };
    }
  },
  'delete.file': {
    label: 'Delete a file',
    reversible: false,
    async run(action, ctx) {
      await sleep(40);
      return { ...receiptFor(action, ctx.rng), deleted: action.path };
    }
  }
};

export function toolError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// A run gets one seeded RNG; the same seed replays the same faults.
export function makeRng(seed) {
  return mulberry32(seed);
}
