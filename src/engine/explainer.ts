// Explanation generator.
//
// PRD section 11 (AI layer): "The deterministic engine calculates
// status and financial correctness. An LLM may summarize structured
// evidence into plain language, but it must never decide whether an
// invariant passed."
//
// This module has two paths:
//  - explainFailure(): deterministic templates, zero external calls,
//    always available. This is the fallback and the original MVP
//    behavior.
//  - explainFailureWithAI(): calls Claude with ONLY the already-computed
//    structured evidence (invariant name, expected vs actual, event
//    timeline) — never raw request bodies, never the decision itself —
//    and asks it to narrate that evidence in plain language. If no
//    ANTHROPIC_API_KEY is set, or the call fails for any reason, it
//    falls straight back to explainFailure() so the tool never breaks
//    in an environment with no key configured.
//
// In both paths, run.verdict was already decided by the deterministic
// evaluator before this module is ever called — nothing here can
// change PASS/FAIL/BLOCKED.

import type { InvariantResult, ScenarioRunResult } from "../types.js";
import { callAiModel, hasApiKey } from "../ai/client.js";

export interface Explanation {
  likely_cause: string;
  business_impact: string;
  suggested_fix: string;
}

const TEMPLATES: Record<
  string,
  (r: InvariantResult, run: ScenarioRunResult) => Explanation
> = {
  "exactly-one-ticket": (r, run) => ({
    likely_cause:
      "The fulfillment handler has no idempotency check for payment_id or event_id, " +
      "so each webhook delivery creates a new ticket instead of recognizing a repeat.",
    business_impact:
      "Duplicate inventory allocation (tickets oversold or double-issued) and extra " +
      "refund/support workload for the affected customer.",
    suggested_fix:
      "Persist and check the payment_id (or a webhook event id) before creating a ticket. " +
      "Return HTTP 200 for an already-processed event without creating another ticket.",
  }),
  "exactly-one-fulfillment": (r, run) => ({
    likely_cause:
      "Fulfillment is triggered directly from the webhook handler without a compensating " +
      "idempotency guard, so replays or retries re-trigger fulfillment.",
    business_impact:
      "Customers may receive duplicate fulfillment (e.g. two tickets, two shipments) for a " +
      "single payment, inflating cost of goods and support volume.",
    suggested_fix:
      "Make fulfillment idempotent on payment_id: check existing fulfillment state before " +
      "creating a new one, ideally inside a database transaction with a unique constraint.",
  }),
  "single-refund": (r, run) => ({
    likely_cause:
      "The refund handler re-issues a refund on retry instead of checking whether one was " +
      "already created for this payment_id.",
    business_impact:
      "Double refunds create real financial leakage and a ledger that no longer reconciles " +
      "with the payment gateway.",
    suggested_fix:
      "Store a unique idempotency key per refund request and short-circuit duplicate " +
      "refund attempts before calling the payment gateway again.",
  }),
};

export function explainFailure(
  result: InvariantResult,
  run: ScenarioRunResult
): Explanation {
  const template = TEMPLATES[result.name];
  if (template) return template(result, run);

  return {
    likely_cause: `The application did not maintain the invariant "${result.expression}" ` +
      `under the injected failure conditions.`,
    business_impact:
      "Unclear from the current evidence — treat as a correctness risk until reviewed.",
    suggested_fix:
      "Add an idempotency or reconciliation check around the affected state transition, " +
      "then re-run this scenario to confirm the fix.",
  };
}

function buildAiPrompt(result: InvariantResult, run: ScenarioRunResult): { system: string; user: string } {
  const system =
    "You are a payments reliability engineer explaining a failed test result to another " +
    "engineer. You are given ONLY structured evidence that a deterministic test engine " +
    "already computed — an invariant that was violated, the expected vs actual values, and " +
    "an event delivery timeline. You do not decide whether the test passed or failed; that " +
    "decision was already made. Your job is only to explain, in plain language, the likely " +
    "root cause, the business impact, and a concrete suggested fix. Be specific and concise. " +
    "Respond with ONLY a JSON object with exactly these three string keys: " +
    '"likely_cause", "business_impact", "suggested_fix". No markdown, no preamble.';

  const evidence = {
    scenario: run.scenario,
    severity: run.severity,
    violated_invariant: {
      name: result.name,
      expression: result.expression,
      expected: result.expected,
      actual: result.actual,
    },
    event_timeline: run.deliveries.map((d) => ({
      event: d.event_type,
      delivery_number: d.delivery_number,
      http_status: d.http_status,
      dropped: d.dropped,
      latency_ms: d.latency_ms,
    })),
  };

  return { system, user: JSON.stringify(evidence, null, 2) };
}

/**
 * AI-narrated explanation with deterministic fallback. Never affects
 * run.verdict, which was already fixed by the invariant evaluator
 * before this is called.
 */
export async function explainFailureWithAI(
  result: InvariantResult,
  run: ScenarioRunResult
): Promise<{ explanation: Explanation; source: "ai" | "deterministic" }> {
  if (!hasApiKey()) {
    return { explanation: explainFailure(result, run), source: "deterministic" };
  }

  const { system, user } = buildAiPrompt(result, run);
  const raw = await callAiModel({ system, user, maxTokens: 500 });

  if (!raw) {
    return { explanation: explainFailure(result, run), source: "deterministic" };
  }

  try {
    const cleaned = raw.replace(/^```json\s*|```\s*$/g, "").trim();
    const parsed = JSON.parse(cleaned);
    if (
      typeof parsed.likely_cause === "string" &&
      typeof parsed.business_impact === "string" &&
      typeof parsed.suggested_fix === "string"
    ) {
      return { explanation: parsed, source: "ai" };
    }
    console.error("[ai] explainer response missing expected keys, falling back to template");
  } catch {
    console.error("[ai] explainer response was not valid JSON, falling back to template");
  }

  return { explanation: explainFailure(result, run), source: "deterministic" };
}

