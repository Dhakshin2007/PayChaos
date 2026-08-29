# PayChaos — Architecture

**Track:** AI Finance Controller
**One-line pitch:** Chaos engineering for payment webhooks — inject duplicate, delayed, dropped, and out-of-order events into a staging checkout flow, deterministically verify financial invariants held, and let AI narrate *why* something broke without ever letting it decide *whether* something broke.

---

## 1. Problem

Razorpay Test Mode answers one question: *can a test transaction succeed?* It doesn't answer the question that actually causes production incidents: *does the merchant's integration stay financially correct when the payment gateway's real-world delivery guarantees kick in?*

Webhooks are delivered **at-least-once**, not exactly-once. Networks are slow. Databases time out. Browser redirects get dropped by flaky mobile connections. Every one of these is routine, expected behavior from Razorpay's side — and every one of them is a common source of real bugs on the merchant's side: double-fulfilled orders, double refunds, or payments that silently never get fulfilled at all.

PayChaos is a chaos-engineering harness purpose-built for this gap. It doesn't test whether a payment *can* succeed. It tests whether a merchant's *entire webhook-driven workflow* stays correct when that payment's confirmation arrives twice, late, out of order, or not at all.

## 2. Design principles

Three decisions shape everything else in this system, and they're worth stating up front because they're the core of the "explainable, bounded, gated" story:

1. **A deterministic engine decides. AI only narrates.**
   Whether a scenario is PASS, FAIL, or BLOCKED is computed by a small, auditable expression evaluator (`tickets(payment_id) == 1`) reading a real observed state snapshot. This decision is made *before* any AI is invoked, and AI is never given the ability to override it. AI's only job, when enabled, is to read the already-computed evidence and explain it in plain English.

2. **Chaos is injected against a real, running app, not simulated on paper.**
   Every scenario spins up an actual Express server, sends actual HTTP webhook requests to it (with real duplication, real delay, real drops), and reads back its actual persisted state. There's no mocking of the thing under test.

3. **Everything is reproducible and auditable.**
   Every scenario is a YAML file with fixed inputs, so every run is repeatable. Every run's result is persisted to a hash-chained SQLite table, so the release history can be verified as untampered after the fact — not just trusted.

## 3. System architecture

```
                        ┌─────────────────────────┐
                        │   CLI  /  Web Dashboard   │
                        │  (paychaos run/demo/fuzz  │
                        │   /generate/audit/history) │
                        └────────────┬─────────────┘
                                     │
                 ┌───────────────────┼───────────────────┐
                 ▼                   ▼                    ▼
      ┌─────────────────┐  ┌─────────────────┐  ┌──────────────────┐
      │ Scenario Loader  │  │  Chaos Fuzzer    │  │  AI Scenario Gen  │
      │  (YAML → spec)   │  │ (10-variation    │  │ (English → YAML,  │
      │                  │  │  matrix sweep)   │  │  AI or heuristic) │
      └────────┬─────────┘  └────────┬─────────┘  └─────────┬─────────┘
               └──────────────┬──────┴──────────────────────┘
                               ▼
                    ┌─────────────────────┐
                    │   Scenario Runner    │
                    │  (orchestrates one   │
                    │   full test cycle)   │
                    └──────────┬───────────┘
                               │
              ┌────────────────┼─────────────────┐
              ▼                ▼                  ▼
    ┌──────────────────┐ ┌───────────┐  ┌──────────────────┐
    │ Synthetic Event    │ │  Failure  │  │     Observer      │
    │ Provider           │ │ Injector  │  │ (reads final       │
    │ (Razorpay-shaped   │ │(duplicate/│  │  merchant state    │
    │  webhook payloads) │ │ delay/drop│  │  via /state)        │
    └──────────┬─────────┘ │/db-fail)  │  └─────────┬──────────┘
               └─────────────┴───────────────────────┘
                               │  actual HTTP requests
                               ▼
                  ┌───────────────────────────┐
                  │  Sample Ticketing Merchant  │
                  │  App (Express, in-memory)   │
                  │  /checkout /webhook /state  │
                  │  /checkout/callback         │
                  └──────────────┬─────────────┘
                                 │ final observed state
                                 ▼
                  ┌───────────────────────────┐
                  │  Deterministic Invariant    │
                  │  Evaluator                  │
                  │  (parses & checks           │
                  │   tickets()==1, etc.)       │
                  └──────────────┬─────────────┘
                                 │ verdict + evidence
                                 │ (verdict is now FINAL)
                                 ▼
                  ┌───────────────────────────┐
                  │  AI Explainer (optional)    │
                  │  Gemini or Claude narrate    │
                  │  root cause / impact / fix   │
                  │  from evidence only —        │
                  │  falls back to templates     │
                  │  if no key / call fails      │
                  └──────────────┬─────────────┘
                                 ▼
              ┌──────────────────┴───────────────────┐
              ▼                                       ▼
   ┌────────────────────┐              ┌───────────────────────────┐
   │  Report Generator    │              │  Persistence (SQLite)      │
   │  (Markdown + HTML,    │              │  hash-chained test_runs,   │
   │   masked payment IDs) │              │  fuzz_runs, projects        │
   └────────────────────┘              └───────────────────────────┘
```

## 4. Components

### 4.1 Sample ticketing merchant app (`src/merchant/`)
A small, deliberately-realistic Express app implementing a checkout → payment → webhook → fulfillment flow: `/checkout`, `/webhook`, `/checkout/callback` (browser redirect), `/state` (observer read), `/__reset`, `/__config` (runtime toggles for the dashboard). It ships with one intentional, toggleable bug — no idempotency check on the webhook handler — so the same scenario can demonstrably go BLOCKED → PASS once the fix is enabled. This is the thing chaos is injected against; nothing about it is mocked.

### 4.2 Synthetic event provider (`src/engine/synthetic-provider.ts`)
Builds Razorpay-shaped webhook payloads (`payment.captured`, `payment.failed`, `refund.created`, etc.) without touching any real payment rails. No live credentials, no real money, ever.

### 4.3 Failure injector (`src/engine/injector.ts`)
Actually delivers events over real HTTP, with configurable duplication (`delivery_count`), delay (`delay_ms`), total loss (`drop`), and a simulated one-time database failure (`db_failure_once`) that returns HTTP 500 once and recovers — exercising the injector's built-in retry-on-5xx logic, the same as a real webhook sender would.

### 4.4 Scenario runner (`src/engine/runner.ts`)
Orchestrates one full cycle: reset merchant state → checkout → deliver events → observe final state → evaluate invariants → compute verdict → (optionally) explain. This is the only place the verdict is decided, and it happens *before* the AI explainer is ever invoked.

### 4.5 Deterministic invariant evaluator (`src/engine/evaluator.ts`)
A small, fixed-grammar expression parser — `tickets(payment_id) == 1`, `order_state(payment_id) != "failed"` — evaluated against the real observed state snapshot. No AI, no heuristics, no ambiguity: this is the one component whose output is the actual release gate.

### 4.6 AI explainer (`src/engine/explainer.ts`, `src/ai/client.ts`)
Two paths behind one interface. `explainFailure()` is deterministic templates — always available, zero external calls. `explainFailureWithAI()` sends **only the already-computed structured evidence** (invariant name, expected vs. actual, event timeline — never raw request bodies, never the verdict-making logic) to Gemini or Claude and asks for a plain-language root cause, business impact, and suggested fix. If no API key is set, or the call fails for any reason, it falls straight back to the templates. Every run records which path was actually used (`explanation_source: "ai" | "deterministic"`), shown as a badge in the dashboard — nothing about this is hidden or asserted without evidence.

**Provider selection is automatic and cost-aware:** `GEMINI_API_KEY` is checked first (Google's free tier requires no card and doesn't expire), falling back to `ANTHROPIC_API_KEY` if that's what's set instead. This was a deliberate choice to keep the tool's AI features genuinely free to run, not just "has an AI feature."

### 4.7 AI scenario generator (`src/engine/ai-scenario-generator.ts`)
Turns a plain-English description ("the refund webhook is delivered twice") into scenario YAML — same two-path design as the explainer: AI drafts it if a key is configured, otherwise a keyword/regex heuristic (event type, duplicate count, delay, drop, DB-failure detection) produces a reasonable scenario on its own. Either way, the output is *just another scenario YAML* — it runs through the exact same deterministic engine as every hand-written scenario, so a bad AI-authored scenario spec can't do anything a bad hand-written one couldn't. AI authors the test; it never grades it.

### 4.8 Chaos fuzzer (`src/engine/fuzzer.ts`)
Instead of testing one failure mode at a time, sweeps a 10-variation matrix (duplicate ×2/×3/×5, delay 500ms/2000ms, dropped entirely, simulated DB failure, and two combined cases) against a scenario's event type and assertions in one command, reusing the exact same runner/evaluator for every variation. This is how the tool finds failure modes beyond the ones anyone thought to hand-write.

### 4.9 Persistence & tamper-evident audit trail (`src/db.ts`)
SQLite via Node's built-in `node:sqlite` (zero install). Schema: `projects`, `test_runs`, `events`, `observations`, `invariant_results`, `fuzz_runs`. Every `test_runs` row commits to the row before it, git-commit style: `row_hash = sha256(prev_hash + canonical(row fields))`. `paychaos audit verify` recomputes the entire chain from genesis and checks it against what's stored — if any row was edited after being written, verification fails and names the exact row. This is the concrete difference between "we log every run" and "we can prove the log wasn't edited after the fact."

### 4.10 Razorpay Test Mode adapter (`src/razorpay/adapter.ts`)
Two pieces that are safe to ship without assuming live network access to Razorpay from every environment: `assertTestModeKey()` rejects any `rzp_live_...` key outright before it's ever stored, and `verifyWebhookSignature()` validates a real Razorpay webhook's HMAC-SHA256 signature per Razorpay's documented scheme. Neither is exercised by the bundled demo — the demo runs entirely on the synthetic provider so it has zero external dependencies — but both are real, complete, testable code for a team that wants to point PayChaos at real `rzp_test_` traffic.

### 4.11 CLI and web dashboard (`src/cli.ts`, `src/dashboard/`, `public/`)
Same engine, two front ends. The CLI (`paychaos run/demo/fuzz/generate/audit/history/project/dashboard`) is the CI-friendly path — correct exit codes, no browser needed. The dashboard is a single local Express process (no build step, vanilla JS) with six screens: Setup (project registration + connectivity check), Scenario Library (+ AI generator), Runner (live SSE event log, live idempotency toggle), Fuzz (matrix results), Report (verdict rendered as an open/locked turnstile gate, AI-source badge), and History (release totals + audit-chain verification button).

### 4.12 CI / GitHub Action (`.github/workflows/paychaos.yml`, `scripts/ci-run-all.mjs`)
Runs the full scenario suite on every PR and posts a single, self-updating summary comment, failing the check if any critical/high-severity scenario is BLOCKED. This is the concrete "a team could adopt this Monday" artifact — `paychaos run` already returns the right exit code; this just wires it into CI.

## 5. Data model

```
projects (id, name, domain_type, base_url, webhook_url, mode, razorpay_key_id, created_at)
test_runs (id, project_id, scenario_name, severity, status, payment_id, order_id,
           started_at, completed_at, release_version, summary, idempotent_mode,
           raw_result, seq, prev_hash, row_hash)      -- hash-chained
events (id, run_id, event_type, delivery_number, delivered_at, http_status,
        latency_ms, dropped)
observations (id, run_id, source, state_json, observed_at)
invariant_results (id, run_id, name, severity, expected_value, actual_value,
                    status, explanation)
fuzz_runs (id, base_scenario, started_at, completed_at, idempotent_mode,
           total_variations, failed_variations, summary_json)
```

## 6. Scenario coverage

| Scenario | What it tests | Default verdict | With fix |
|---|---|---|---|
| `happy-path` | baseline, no chaos | PASS | PASS |
| `duplicate-webhook` | `payment.captured` delivered twice | **BLOCKED** | PASS |
| `lost-callback` | browser redirect never arrives, webhook must still confirm | PASS | PASS |
| `delayed-webhook` | `payment.captured` arrives late | PASS | PASS |
| `db-timeout` | transient DB failure, webhook retries, exactly-once fulfillment on recovery | PASS | PASS |
| `duplicate-refund` | `refund.created` retried | **BLOCKED** | PASS |
| `out-of-order-events` | `payment.failed` arrives before `payment.captured` | PASS | PASS |

Plus the chaos fuzzer's 10-variation matrix, runnable against any scenario's event type on demand.

## 7. Safety

- Only synthetic or test-mode events are ever generated; nothing in this codebase can call a live Razorpay production endpoint.
- Production Razorpay keys (`rzp_live_...`) are rejected outright at registration time, before any scenario can run against them.
- Payment and order IDs are masked in every report (`pay_****p001`).
- The invariant evaluator is fully deterministic; no verdict is ever decided by a model.
- No refund, payout, or charge is ever actually executed — the merchant app is an in-memory sample that resets on every run.
- API keys are read from the environment only — never logged, never persisted, never written to a report.

## 8. What's verified vs. what isn't (honest scope)

**Verified live, end-to-end:**
- Core engine and all 7 scenarios, including the BLOCKED → fix → PASS demo path
- Persistence, tamper-evident audit chain (including a deliberate-tamper detection test)
- Chaos fuzzer against both buggy and fixed merchant app states
- Real AI narration via a live Gemini API key (confirmed `explanation_source: "ai"` in a saved run)
- Graceful fallback behavior for both AI providers under invalid/unreachable conditions

**Implemented, not yet verified on external infrastructure:**
- The GitHub Action has been simulated locally (`scripts/ci-run-all.mjs` produces correct exit codes and a valid summary either way) but not yet executed on a real GitHub Actions runner.
- External project execution is contract-based: a registered project only works as a scenario target if its app implements the same four observer endpoints as the sample app. There's no generic adapter for an arbitrary third-party staging app.
- SQLite is a deliberate choice for a single-developer or CI-runner context; a shared multi-user deployment would swap it for Postgres — the schema, including the hash chain, translates directly.

## 9. Tech stack

TypeScript, Node.js 22+ (native `node:sqlite`, ESM), Express, `commander`, `js-yaml`. No frontend build step — the dashboard is vanilla HTML/CSS/JS served statically. AI: Google Gemini (`gemini-2.5-flash`, free tier) or Anthropic Claude, auto-selected by whichever API key is present.
