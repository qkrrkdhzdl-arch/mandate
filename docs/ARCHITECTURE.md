# Architecture

## The problem

People are wiring agents to mail, calendars, money and publishing. The failure mode that matters is
not "the agent was wrong" — it is "the agent did something nobody had authorised, and afterwards the
record was whatever the agent said it was". Two things are missing from most agent stacks: an
authority that is *written down before the run* and an *audit* that survives the agent.

Mandate is a minimal, inspectable implementation of both.

## Components

```
        ┌─────────────┐   goal text   ┌──────────────┐
        │  ui.js      │──────────────▶│  plan.js     │  rule mapper (LLM seam)
        └─────┬───────┘               └──────┬───────┘
              │ run                          │ steps
              ▼                              ▼
        ┌───────────────────────────────────────────┐
        │ runtime.js  — queue, approval gate,        │
        │ retries/backoff, breaker, revocation       │
        └───┬───────────────┬───────────────┬───────┘
            │ action        │ verdict       │ event
            ▼               ▼               ▼
     ┌────────────┐   ┌────────────┐  ┌────────────┐
     │ risk.js    │   │ policy.js  │  │ audit.js   │
     │ model only │   │ clauses    │  │ hash chain │
     │ escalates  │   │ decide     │  │ + ES256    │
     └────────────┘   └────────────┘  └────────────┘
            │               │
            └──────▶ tools.js (mock, idempotent, seeded faults)
```

### policy.js — the Sentinel

Clauses are evaluated in a fixed order, and the first refusal wins:

1. `NO_MANDATE` → the agent has no authority at all
2. `MANDATE_REVOKED`
3. `MANDATE_EXPIRED`
4. `OUTSIDE_WINDOW` (time window in the mandate's timezone)
5. `TOOL_DENIED` (explicit withholding, e.g. `publish.*`, `delete.*`)
6. `TOOL_NOT_GRANTED` (allow-list of granted tools, with `ns.*` wildcards)
7. `AMOUNT_OVER_CAP`
8. `DAILY_CAP` (spent today + this amount)
9. `RECIPIENT_UNKNOWN` → approval
10. `RATE_DAY` (refusal) / `RATE_HOUR` (approval), `DUPLICATE` (fingerprint already ran),
    `IRREVERSIBLE` (not pre-authorised), `RISK_SCORE` (≥ the signed threshold) → approval

The verdict object carries `decision` (`ALLOW` / `APPROVAL` / `DENY`), the reason list with a `ref`
back to the mandate field that produced it, and the evaluation time. Every verdict is written to the
chain, so "why did it stop?" is answerable months later without the agent's cooperation.

### risk.js — deliberately weak

A logistic regression over nine features (payment, amount ratio, amount, unknown recipient,
irreversibility, off-hours, first use of the tool, position in the plan, outbound-ness). Weights and
metrics live in `model/risk_model.json`; the training script is `tools/train_risk.py`.

It exists to *escalate*, not to decide: at or above the signed threshold the step needs a human, and
the explanation panel shows each feature's contribution so the human can see whether the escalation
is about the amount, the recipient or the hour.

The honest caveat, repeated in the UI and README: the labels came from a written rule, so AUC 0.9455
measures how faithfully the model reproduces that rule, not real-world risk accuracy. Fabricating
that number would have been easier; stating it is the point.

### runtime.js — the parts that fail

- **Queue** — steps run in order; a step that needs approval *stops* the queue (no "continue and ask
  later", which is how approvals get bypassed in practice).
- **Retries** — `RATE_LIMITED` and `TIMEOUT` retry up to three times with 200/450/900 ms backoff; the
  log records each attempt and the delay.
- **Circuit breaker** — two consecutive failures on a tool open the breaker; later steps for that tool
  are refused with `CIRCUIT_OPEN` without touching the dependency.
- **Idempotency** — every action carries a fingerprint; a repeat is refused by `DUPLICATE`, and tools
  return the original receipt if the same key arrives twice.
- **Persistence** — the run (events, ledger, cursor) is written to `localStorage` after each event, so
  a reload resumes rather than re-spends.
- **Revocation** — `revoke()` stamps the mandate; the next policy check aborts the run.

### audit.js — two separate claims

`verifyChain()` recomputes every hash from its body and checks the `prev_hash` link. That proves the
record was not edited after the fact. `ES256` signing proves *who* sealed it — and the private key is
held only in the tab that created it, never in storage. Reload the page and you can still verify old
chains, but you cannot forge a new report as that principal. That asymmetry is the design, not an
oversight; a key persisted in `localStorage` would be extractable by any script on the origin.

## Threat model — what this does and does not stop

**Stops:** an agent exceeding a money cap, paying an unlisted recipient, acting outside the signed
hours, repeating a payment, publishing or deleting when withheld, acting after expiry or revocation,
and quietly rewriting its own history.

**Does not stop:** an agent with access to the tab's JavaScript (it can call the tools directly —
Mandate is the control plane, not a sandbox), a compromised page origin, a human who approves
everything reflexively, or a lie *inside* an allowed action (a wrong invoice amount that is still under
the cap). Those need different controls: process isolation, origin integrity, approval UI that shows
the goods, and reconciliation against the counterparty's records.

## Swapping the planner for an LLM

`plan.js` returns `{goal, matched, steps}` and every step is `{id, tool, label, action}`. A model that
emits the same structure drops in without touching the Sentinel — which is the argument: put the model
where it can be wrong, and keep the authority where it cannot be argued with. The planner's output is
signed into the run's first event, so a post-hoc reviewer can compare what was planned with what was
attempted.

## Performance

The whole app is ~1,500 lines of plain ES modules with no dependencies; a run of five steps with two
injected faults completes in under a second on a laptop, and every step is bounded by the tool timeout.
Model inference is a dot product of nine weights.
