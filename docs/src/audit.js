// audit.js — an append-only chain and a signed report.
//
// Two separate claims are kept separate on purpose:
//   1. the chain proves the record was not edited afterwards (hash linkage),
//   2. the signature proves who sealed it (ECDSA P-256, created in the page).
// The private key never leaves the tab and is not written to storage: reload
// the page and you can still verify old chains, but you cannot sign a new
// report as that principal. That is the intended behaviour, not a bug.

import { canonical, sha256Hex } from './canonical.js';

const GENESIS = '0'.repeat(64);

export async function appendEvent(events, event) {
  const prev = events.length ? events[events.length - 1].hash : GENESIS;
  const body = {
    seq: events.length + 1,
    at: event.at,
    type: event.type,
    actor: event.actor || 'system',
    detail: event.detail ?? null,
    prev_hash: prev,
  };
  const hash = await sha256Hex(canonical(body));
  return { ...body, hash };
}

export async function verifyChain(events) {
  let prev = GENESIS;
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    const body = { seq: e.seq, at: e.at, type: e.type, actor: e.actor, detail: e.detail, prev_hash: e.prev_hash };
    const expected = await sha256Hex(canonical(body));
    if (e.prev_hash !== prev) return { ok: false, at: e.seq, reason: 'prev_hash does not match the previous event' };
    if (expected !== e.hash) return { ok: false, at: e.seq, reason: 'hash does not match the event body' };
    prev = e.hash;
  }
  return { ok: true, count: events.length, head: prev };
}

export async function createSigner() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const fingerprint = (await sha256Hex(canonical(publicJwk))).slice(0, 32);
  return {
    fingerprint,
    publicJwk,
    async sign(payload) {
      const data = new TextEncoder().encode(canonical(payload));
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, data);
      return b64(new Uint8Array(sig));
    }
  };
}

export async function verifySignature(payload, signatureB64, publicJwk) {
  const key = await crypto.subtle.importKey('jwk', publicJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const data = new TextEncoder().encode(canonical(payload));
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64(signatureB64), data);
}

export async function buildReport({ mandate, mandateHash, events, signer }) {
  const chain = await verifyChain(events);
  const counts = events.reduce((acc, e) => {
    acc[e.type] = (acc[e.type] || 0) + 1;
    return acc;
  }, {});
  const payload = {
    report_version: 1,
    mandate_id: mandate.id,
    mandate_hash: mandateHash,
    principal: mandate.principal,
    issued_at: mandate.issued_at,
    revoked_at: mandate.revoked_at || null,
    events: events.length,
    counts,
    chain_head: chain.head,
    first_event: events[0]?.at || null,
    last_event: events[events.length - 1]?.at || null,
  };
  const signature = signer ? await signer.sign(payload) : null;
  return {
    payload,
    signature,
    signer: signer ? { public_jwk: signer.publicJwk, fingerprint: signer.fingerprint, alg: 'ES256' } : null,
    events,
    note: signature
      ? 'Signed in this tab. Verification needs only the public key below.'
      : 'No signature: the signing key was session-only and this tab no longer holds it. The hash chain is still verifiable.'
  };
}

function b64(bytes) {
  let s = '';
  bytes.forEach(b => (s += String.fromCharCode(b)));
  return btoa(s);
}
function unb64(str) {
  const raw = atob(str);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
