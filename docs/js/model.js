// model.js — loads model/risk_model.json once, in the browser or under test.
let cached = null;

export async function loadModel() {
  if (cached) return cached;
  const url = new URL('../model/risk_model.json', import.meta.url);
  const res = await fetch(url);
  if (!res.ok) throw new Error('risk_model.json could not be loaded (' + res.status + ')');
  cached = await res.json();
  return cached;
}
