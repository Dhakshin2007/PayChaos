# PayChaos

Payment chaos-engineering and financial-correctness testing for merchant staging environments.

> Razorpay Test Mode validates whether a test transaction can happen.
> PayChaos validates whether your **complete payment workflow** stays
> correct when payment events are delayed, duplicated, lost, or
> reordered.

This is the hackathon MVP described in the PRD: one merchant domain
(event ticketing), a synthetic payment-event provider, a failure
injector, a deterministic invariant evaluator, and PASS/BLOCK reports —
all running **SAFE MODE — no real money is ever used.**

## Quickstart

```bash
npm install
npm run build

# See what's available
node dist/cli.js list

# Run one scenario against the sample ticketing app
node dist/cli.js run --scenario duplicate-webhook

# Run the full hackathon demo path in one command:
#   1) happy path -> PASS
#   2) duplicate webhook against the buggy app -> RELEASE BLOCKED
#   3) same scenario, idempotency fix enabled -> PASS
node dist/cli.js demo

# Start the local web dashboard (Screens 1-6)
node dist/cli.js dashboard
# -> http://127.0.0.1:4100
```

Each `run` writes a Markdown + HTML report to `reports/<scenario>.html`,
persists the result to a local SQLite release history, and exits
non-zero for `BLOCKED`/`FAIL` — so it drops straight into CI:

```bash
paychaos run --scenario duplicate-webhook || exit 1
```

## Dashboard

`node dist/cli.js dashboard` starts a single local Express process with
6 screens (the 5 from the PRD, plus Fuzz):

1. **Setup** — register a staging project (name, base/webhook URL,
   mode, optional `rzp_test_` key) and run a connectivity check. The
   bundled sample ticketing app registers itself automatically.
2. **Scenario library** — cards for all 7 scenarios with severity,
   difficulty, and estimated duration, plus a text box to generate a
   new scenario from a plain-English description (AI or heuristic).
3. **Runner** — pick a scenario + target, toggle the idempotency fix
   live, and watch the event log stream in over SSE as it runs.
4. **Fuzz** — pick a scenario, run the 10-variation chaos matrix
   against it, and watch each variation's verdict stream in live.
5. **Report** — the PASS/BLOCK verdict (rendered as a turnstile gate:
   open for PASS, locked for BLOCKED), event timeline, invariant
   table, and root cause/remediation (tagged AI-narrated or template).
   Exportable as HTML or Markdown.
6. **History** — every run ever executed (CLI or dashboard), persisted
   locally in SQLite with a tamper-evident hash chain you can verify
   from the screen, plus PASS/BLOCKED/FAIL/INCONCLUSIVE totals.

Everything runs from one process on your machine — no external
services, no signup, no data leaves localhost.

## What's new: AI, fuzzing, CI, and a tamper-evident history

Five features on top of the original MVP, aimed squarely at the
buildathon's "explainable, bounded, gated" + "meaningful use of AI" +
"audit trail" + "handle failure gracefully" criteria:

### 1. AI root-cause narrator
`src/engine/explainer.ts` now has two paths behind one interface.
`explainFailure()` is the original deterministic templates. `explainFailureWithAI()`
calls the configured AI provider (Gemini or Claude) with **only the already-computed structured evidence** —
invariant name, expected vs actual, event timeline — and asks it to
narrate root cause / business impact / suggested fix in plain
language. It never sees raw request bodies and never decides the
verdict; PASS/FAIL/BLOCKED is fixed by the deterministic evaluator
before this is ever called. If no AI provider key is set, or the
call fails for any reason, it falls straight back to the templates —
the tool always works with zero setup. Every run records which path
was used (`explanation_source: "ai" | "deterministic"`), shown as a
badge on the Report screen.

### 2. AI scenario generator
`paychaos generate --describe "the refund webhook is delivered twice"`
turns a plain-English description into scenario YAML — same two-path
design: the configured AI provider drafts it if a key is set, otherwise a keyword
heuristic (event type, duplicate count, delay, drop, DB-failure) does
a decent job on its own. Either way, the output is just another
scenario YAML — it runs through the *exact same* deterministic
engine as every hand-written scenario, so a bad AI-authored scenario
can't do anything a bad hand-written one couldn't. Available via CLI
(`--save`, `--run`) and as a form at the top of the dashboard's
Scenario Library screen.

### 3. Chaos fuzzer
`paychaos fuzz --scenario duplicate-webhook` sweeps a 10-variation
matrix (duplicate ×2/×3/×5, delay 500ms/2000ms, dropped, simulated DB
failure, and two combined cases) against that scenario's event type
and assertions, reusing the same injector/runner/evaluator for every
variation. This is meaningfully different from the 7 hand-written
scenarios: instead of testing one failure mode, it tests a whole
neighborhood of failure modes in one command and tells you exactly
which combinations are still dangerous. Results persist to a separate
`fuzz_runs` table (`paychaos fuzz-history`) and are available live in
the dashboard's Fuzz screen with streaming progress.

### 4. Tamper-evident audit trail
Every row in `test_runs` now commits to the row before it — git-commit
style: `row_hash = sha256(prev_hash + row fields)`. `paychaos audit verify`
recomputes the entire chain from genesis and checks it against what's
stored; if any row was edited after being written, verification fails
and names the exact row. This upgrades "we log every run" to "we can
prove the log wasn't edited after the fact" — a concrete, checkable
claim rather than a description. Also available from the dashboard's
History screen ("Verify audit chain" button).

### 5. GitHub Action / PR release gate
`.github/workflows/paychaos.yml` + `scripts/ci-run-all.mjs` run the
full scenario suite on every PR and post a single, self-updating
summary comment (pass/block per scenario), failing the check if any
critical/high scenario is blocked. This is the concrete "a team could
adopt this Monday" artifact — `paychaos run` already returns the right
exit code; this just wires it into CI. Tested locally end-to-end
(exit 1 when blocked, exit 0 when fixed, valid `ci-summary.json`
either way); not yet exercised on a real GitHub Actions runner.

## How it works

```text
                 CLI (paychaos run/demo/list)
                          ↓
                    Scenario Loader (YAML)
                          ↓
                   Scenario Runner
                 ↙          ↓          ↘
          Event Injector  Clock  Observer
                          ↓
                Sample Ticketing Merchant App
                (in-memory, embedded, ephemeral)
                          ↓
                 Invariant Evaluator (deterministic)
                          ↓
                 Report + PASS/BLOCK Verdict
```

- **Sample merchant app** (`src/merchant`) — a tiny Express ticketing
  app with a `/checkout`, `/webhook`, `/checkout/callback`, and
  `/state` endpoint. It's started fresh, in-process, for every run so
  results are reproducible. It ships with a deliberate bug (no
  webhook idempotency check) that `--idempotent` fixes, so the demo
  can show BLOCKED → PASS on the same scenario.
- **Synthetic event provider** (`src/engine/synthetic-provider.ts`) —
  builds Razorpay-shaped webhook payloads without touching any real
  payment rails.
- **Failure injector** (`src/engine/injector.ts`) — actually delivers
  events with configurable duplication, delay, drop, latency, and
  retry-on-5xx behavior.
- **Invariant evaluator** (`src/engine/evaluator.ts`) — a small,
  fully deterministic expression parser (`tickets(payment_id) == 1`,
  `order_state(payment_id) != "failed"`, ...). No AI involved — this
  is the part that decides PASS/FAIL/BLOCKED.
- **Explainer** (`src/engine/explainer.ts`) — template-based plain
  -language explanation of *why* an invariant failed. Deterministic by
  design (see "AI layer" below); swap in a real LLM call here later if
  you want narrative variety, but it must never be given the power to
  change a verdict.
- **Report generator** (`src/engine/report.ts`) — Markdown + HTML,
  with payment/order IDs masked to their last 4 characters.

## Scenarios

All 7 scenarios from the PRD's use cases A–F (plus the bonus duplicate-refund):

| Scenario | Use case | Default verdict | With `--idempotent` |
|---|---|---|---|
| `happy-path` | baseline | PASS | PASS |
| `duplicate-webhook` | A: duplicate delivery of `payment.captured` | **BLOCKED** | PASS |
| `lost-callback` | B: browser redirect never arrives | PASS | PASS |
| `delayed-webhook` | C: `payment.captured` arrives late | PASS | PASS |
| `db-timeout` | D: transient DB failure, webhook retries | PASS | PASS |
| `duplicate-refund` | E: retried `refund.created` | **BLOCKED** | PASS |
| `out-of-order-events` | F: `payment.failed` arrives before `payment.captured` | PASS | PASS |

Scenarios are plain YAML (`scenarios/*.yaml`) — see PRD §10 for the
format. Add your own by dropping a new file in `scenarios/`.

```yaml
name: duplicate-captured-webhook
payment:
  id: pay_test_123
  order_id: order_test_123
  amount: 49900
events:
  - type: payment.captured
    delivery_count: 2
assertions:
  - name: exactly-one-ticket
    expression: tickets(payment_id) == 1
severity: critical
```

## CLI reference

```text
paychaos list                          List available scenarios
paychaos run --scenario <name>         Run one scenario, write a report, set exit code
  --idempotent                         Run the merchant app with the fix enabled
  --simulate-db-failure                Inject one transient DB failure per event (use case D)
paychaos demo                          Run the full happy-path -> BLOCK -> fix -> PASS demo
paychaos history                       Show persisted release history + totals
paychaos audit verify                  Recompute and check the tamper-evident hash chain
paychaos generate --describe "<text>"  Generate a scenario YAML from a description (AI or heuristic)
  --save <name>                        Save to scenarios/<name>.yaml
  --run                                Immediately run the generated scenario
paychaos fuzz --scenario <name>        Run the 10-variation chaos matrix against a scenario's event type
  --idempotent                         Fuzz against the idempotency-fixed merchant app
paychaos fuzz-history                  Show past fuzz runs
paychaos project add                   Register a staging project (FR-1)
  --name --base-url --webhook-url      required
  --domain-type --mode                 optional (default: ticketing / synthetic)
  --razorpay-key-id <rzp_test_...>     optional — rzp_live_ keys are rejected outright
paychaos project list                  List registered projects
paychaos dashboard [--port 4100]       Start the local web dashboard (Screens 1-6)
```

### Enabling real AI (optional — Gemini or Claude)

The AI layer is provider-agnostic. Set **either** key and it's picked up
automatically — no code change, no flag:

```bash
# Option A: Google Gemini — genuinely free tier (no card, no expiration,
# ~1,500 requests/day on Flash). The recommended zero-cost default.
export GEMINI_API_KEY=...

# Option B: Anthropic Claude — no ongoing free tier, but new accounts get
# a one-time ~$5 trial credit (no card, phone verification only). At the
# token volumes this project actually uses (short structured-evidence
# calls, a few hundred tokens each), that credit comfortably covers a
# full buildathon's worth of testing and demoing.
export ANTHROPIC_API_KEY=...

node dist/cli.js run --scenario duplicate-webhook   # root cause now narrated by AI
node dist/cli.js generate --describe "..."          # scenario now drafted by AI
```

If both keys happen to be set, Gemini is used by default (it's free);
force a specific provider with `PAYCHAOS_AI_PROVIDER=gemini` or
`PAYCHAOS_AI_PROVIDER=anthropic`. Without either key, both features fall
back to deterministic behavior (templates / heuristic parsing
respectively) automatically — nothing breaks, nothing needs a flag. This
fallback is itself tested: the `demo` command runs clean with no key
configured, and both providers' error-handling paths were verified to
fail gracefully (not crash) against invalid keys.

## Data & persistence

Every run — from the CLI or the dashboard — is persisted to a local
SQLite database at `data/paychaos.sqlite` (via Node's built-in
`node:sqlite`, so there's nothing to install or configure). Tables
mirror the PRD §12 data model: `projects`, `test_runs`, `events`,
`observations`, `invariant_results`. Delete the `data/` folder to
reset everything.

## Connecting real Razorpay Test Mode

`src/razorpay/adapter.ts` implements the two integration pieces that
are safe to ship without assuming network access to `api.razorpay.com`
from every environment:

- **`assertTestModeKey`** — rejects any `rzp_live_...` key outright
  (FR-2 / §15.1). Both `paychaos project add --razorpay-key-id` and
  the dashboard's project form call this before a key is ever stored.
- **`verifyWebhookSignature`** — validates a real Razorpay webhook's
  `X-Razorpay-Signature` header (HMAC-SHA256 over the raw body) per
  Razorpay's documented scheme. Pass `webhookSecret` to
  `createMerchantApp(...)` to turn this on for a merchant app that
  receives real webhooks.
- **`createTestOrder`** — a thin wrapper around the real Razorpay
  Orders API for creating `rzp_test_` orders.

None of this is exercised by `paychaos demo` or the bundled sample
app, which run entirely against the synthetic provider so the demo
has zero external dependencies and zero flakiness. To go further:
point a registered project's `base_url`/`webhook_url` at your real
staging app (Setup screen or `paychaos project add`), and have that
app implement the same small "observer contract" the sample app does
(`/checkout`, `/webhook`, `/state`, `/__reset`) — see
`src/merchant/merchant-app.ts` for the exact shape.

## Safety (PRD §15)

- Only synthetic / test-mode events are ever generated — nothing here
  can call a live Razorpay production endpoint.
- Payment and order IDs are masked in every report.
- The invariant evaluator is fully deterministic; nothing about a
  verdict is decided by a model.
- No refund, payout, or charge is ever actually executed — the
  merchant app is an in-memory sample staging app that resets on every
  run.
- `GEMINI_API_KEY` / `ANTHROPIC_API_KEY`, if you set one, is read from
  the environment only — it's never logged, never written to a report,
  and never persisted to `data/paychaos.sqlite`. Keep it out of
  version control (`.gitignore` already excludes `.env`).

## Extending to real Razorpay Test Mode

See "Connecting real Razorpay Test Mode" above.

## CI / GitHub Action

`.github/workflows/paychaos.yml` runs the full scenario suite on every
PR against `main` and posts a single, self-updating summary comment.
To use it as-is (against the bundled sample app, as a working
reference): push this repo to GitHub and open a PR — no secrets or
setup required, since the sample app runs in-process inside the job.
To point it at your own staging app, swap `scripts/ci-run-all.mjs`'s
merchant target for your app's base URL (see "Connecting real
Razorpay Test Mode" above for the contract it needs to implement).

```bash
# what the Action runs, locally:
npm run build
node scripts/ci-run-all.mjs              # exit 1 if any critical/high scenario is BLOCKED
node scripts/ci-run-all.mjs --idempotent # exit 0 once the fix is in
```

## What's still open

Honest scope check, updated after adding AI/fuzz/CI/audit:

- **External project execution is contract-based, not automatic.** A
  registered project only works as a scenario target if its app
  implements the same observer endpoints as the sample app
  (`/webhook`, `/state`, `/__reset`, `/checkout`). There's no generic
  adapter for an arbitrary third-party staging app yet.
- **The AI provider integrations are real, complete code, verified up
  to the network boundary — not confirmed against a live successful
  response.** Both Gemini and Anthropic paths were tested with invalid
  keys and correctly fail gracefully (caught 401/403 responses, no
  crash, clean fallback to deterministic behavior). `generativelanguage.googleapis.com`
  isn't reachable from this build sandbox at all, so the Gemini path
  in particular has never received a real response here. Run it with
  your own key before demo day to confirm the full round trip.
- **The GitHub Action is written and locally simulated, not run on a
  real Actions runner.** `scripts/ci-run-all.mjs` is tested directly
  (correct exit codes, valid JSON summary either way); the workflow
  YAML is syntax-validated but has never actually executed on GitHub —
  push it and open a PR to confirm the comment-posting step works as
  written.
- **SQLite, not Postgres/Supabase.** Fine for a single local developer
  or a CI runner; if you need a shared, multi-user history, swap
  `src/db.ts` for a Postgres client — the schema (including the hash
  chain) translates directly.
- **The tamper-evident chain detects, it doesn't prevent.** Someone
  with direct filesystem access to `data/paychaos.sqlite` can still
  edit a row — `paychaos audit verify` will then correctly report the
  chain as broken and name the row, but nothing stops the edit itself.
  That's the honest scope of a local-only hash chain; true prevention
  needs an append-only store or a remote log.
- **The fuzz matrix is a fixed, hand-picked set of 10 variations**, not
  a true property-based/random fuzzer. It's reproducible and fast by
  design, but it won't find failure modes outside the parameters it
  already sweeps (delivery count, delay, drop, DB failure).

## Roadmap

See PRD §17: GitHub Actions integration, custom YAML scenario packs,
subscription/marketplace/payout coverage, and team dashboards are
Phase 2+ and intentionally out of scope for this MVP.
