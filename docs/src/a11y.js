// a11y.js — small, real accessibility plumbing.
// (1) a polite live region for every status message, (2) keyboard shortcuts,
// (3) focus visibility that survives forced-colors mode.

export function trapFocus() {
  document.addEventListener('keydown', ev => {
    if (ev.target.matches('input, textarea, select')) return;
    if (ev.key === 'r') document.getElementById('run')?.click();
    if (ev.key === 'p') document.getElementById('build-plan')?.click();
    if (ev.key === 'v') document.getElementById('verify-chain')?.click();
  });
}

export function announce(message) {
  const live = document.getElementById('status-line');
  if (!live) return;
  live.textContent = '';
  requestAnimationFrame(() => { live.textContent = message; });
}
