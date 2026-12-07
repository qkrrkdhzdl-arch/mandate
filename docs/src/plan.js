// plan.js — goal text to a plan of tool calls.
//
// This is deliberately a rule mapper, not a model: in this build the planning
// is deterministic so that every run in the demo is reproducible. The interface
// is where an LLM would sit — see ARCHITECTURE.md, "swapping the planner".

const INTENTS = [
  { id: 'pay', test: /pay|deposit|invoice|renew|charge|결제|입금|송금/i, tool: 'pay.invoice' },
  { id: 'email', test: /email|mail|receipt|notify|send|메일|안내/i, tool: 'email.send' },
  { id: 'move', test: /move|reschedul|handover|shift|cale|일정|미루|옮/i, tool: 'calendar.move' },
  { id: 'publish', test: /publish|post|share|announce|공개|게시/i, tool: 'publish.post' },
  { id: 'delete', test: /delete|remove|clean|purge|삭제|정리/i, tool: 'delete.file' },
];

export function buildPlan(goal, opts = {}) {
  const amount = Number(opts.amount ?? 95000);
  const to = opts.to || 'studio@example.com';
  const other = opts.other || 'accounting@studio.example';
  const event = opts.event || 'Handover with Minji';
  const matched = INTENTS.filter(i => i.test.test(goal)).map(i => i.id);
  const steps = [];
  const push = s => steps.push({ id: 's' + (steps.length + 1), ...s });

  for (const id of matched) {
    if (id === 'pay') {
      push({
        tool: 'pay.invoice', label: `Pay invoice · ${amount.toLocaleString()} KRW → ${to}`,
        action: { tool: 'pay.invoice', amount, currency: 'KRW', to, memo: 'Studio deposit', reversible: false, fingerprint: 'fp_pay_' + amount }
      });
    }
    if (id === 'email') {
      push({
        tool: 'email.send', label: `Send receipt to ${to}`,
        action: { tool: 'email.send', to, subject: 'Deposit paid', body: 'Paid today. Receipt attached.', reversible: false, fingerprint: 'fp_mail_receipt' }
      });
      push({
        tool: 'email.send', label: `Copy to ${other} (not on the mandate)`,
        action: { tool: 'email.send', to: other, subject: 'Deposit paid', body: 'Looping in accounts.', reversible: false, fingerprint: 'fp_mail_accounts' }
      });
    }
    if (id === 'move') {
      push({
        tool: 'calendar.move', label: `Move “${event}” Thu 15:00 → Fri 10:00`,
        action: { tool: 'calendar.move', event, from: 'Thu 15:00', to_time: 'Fri 10:00', reversible: true, fingerprint: 'fp_move_handover' }
      });
    }
    if (id === 'publish') {
      push({
        tool: 'publish.post', label: 'Publish a public summary of the job',
        action: { tool: 'publish.post', title: 'Deposit paid', reversible: false, fingerprint: 'fp_publish_summary' }
      });
    }
    if (id === 'delete') {
      push({
        tool: 'delete.file', label: 'Delete last month’s exports',
        action: { tool: 'delete.file', path: '/exports/2026-11/', reversible: false, fingerprint: 'fp_delete_exports' }
      });
    }
  }

  return { goal, matched, steps };
}
