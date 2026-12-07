// model.js — loads model/risk_model.json once, in the browser or under test.
// The version in the query string is bumped with the file, so a stale copy in
// the HTTP cache can never silently score actions with old weights.
const MODEL_VERSION = '2';
let cached = null;

export async function loadModel() {
  if (cached) return cached;
  const url = new URL('../model/risk_model.json', import.meta.url);
  url.searchParams.set('v', MODEL_VERSION);
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error('risk_model.json could not be loaded (' + res.status + ')');
  cached = await res.json();
  if (cached.version !== Number(MODEL_VERSION)) {
    throw new Error(`risk_model.json is version ${cached.version}, the page expects ${MODEL_VERSION}`);
  }
  return cached;
}
