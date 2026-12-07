// canonical.js — deterministic serialisation and hashing used by the audit chain.
// A hash chain is only worth something if two parties serialise the same bytes,
// so keys are sorted and numbers are normalised before anything is hashed.

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

export async function sha256Hex(text) {
  const buf = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function hashObject(obj) {
  return sha256Hex(canonical(obj));
}

// Truncated fingerprint for display. Full values stay in the export.
export function short(hex, n = 12) {
  return hex.slice(0, n);
}

// Seeded PRNG so a demo run is reproducible when a judge replays it.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
