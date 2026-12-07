// mandate.js — building, signing and fingerprinting the mandate itself.
import { canonical, sha256Hex } from './canonical.js';
import { createSigner } from './audit.js';

export function defaultFields() {
  return {
    principal: 'Gaon Park',
    purpose: 'Pay the studio deposit, keep the handover moving, and report back.',
    cap: 150000,
    daily: 300000,
    recipients: 'studio@example.com',
    windowStart: '00:00',
    windowEnd: '23:59',
    threshold: 0.60,
    days: 7,
  };
}

export function buildMandate(fields, nowIso = new Date().toISOString()) {
  const expires = new Date(new Date(nowIso).getTime() + Number(fields.days) * 86400000).toISOString();
  return {
    v: 1,
    id: 'mand_' + Math.random().toString(16).slice(2, 10),
    principal: fields.principal,
    agent: 'Mandate runner (browser)',
    purpose: fields.purpose,
    issued_at: nowIso,
    expires_at: expires,
    time_window: { start: fields.windowStart, end: fields.windowEnd, tz: 'Asia/Seoul' },
    tools: {
      'pay.invoice': {
        max_amount: Number(fields.cap),
        max_total: Number(fields.daily),
        currency: 'KRW',
        approval_threshold: Number(fields.threshold),
        limits: { per_hour: 4, per_day: 8 }
      },
      'email.send': {
        recipients: fields.recipients.split(',').map(s => s.trim()).filter(Boolean),
        // The recipient list is the limit for mail: sending to a listed address
        // is pre-authorised, sending anywhere else asks the human.
        irreversible: 'allow',
        approval_threshold: Number(fields.threshold),
        limits: { per_hour: 5, per_day: 12 }
      },
      'calendar.move': { limits: { per_hour: 6, per_day: 20 } }
    },
    deny: ['delete.*', 'publish.*'],
    signature: null,
  };
}

export async function signMandate(mandate) {
  const signer = await createSigner();
  const body = { ...mandate };
  delete body.signature;
  const mandateHash = await sha256Hex(canonical(body));
  const signature = await signer.sign({ mandate: body, hash: mandateHash });
  const signed = { ...mandate, signature: { alg: 'ES256', value: signature, public_jwk: signer.publicJwk, fingerprint: signer.fingerprint } };
  return { mandate: signed, signer, mandateHash };
}
