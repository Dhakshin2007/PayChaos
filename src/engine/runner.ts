// Scenario runner.
//
// Orchestrates: Event Injector -> Merchant Staging App -> Observer ->
// Invariant Evaluator -> Report/Verdict, matching the architecture
// diagram in PRD section 11.

import type {
  ObservationSnapshot,
  ScenarioDefinition,
  ScenarioRunResult,
  Verdict,
} from "../types.js";
import { deliverEvent } from "./injector.js";
import { evaluateAssertion } from "./evaluator.js";
import { explainFailureWithAI } from "./explainer.js";

export interface RunnerOptions {
  merchantBaseUrl: string;
  onLog?: (line: string) => void;
}

async function observe(
  merchantBaseUrl: string,
  paymentId: string
): Promise<ObservationSnapshot> {
  const res = await fetch(
    `${merchantBaseUrl}/state?payment_id=${encodeURIComponent(paymentId)}`
  );
  const data = (await res.json()) as any;
  return {
    source: "merchant_state",
    observed_at: new Date().toISOString(),
    payment_id: data.payment_id,
    order_id: data.order_id,
    payment_state: data.payment_state,
    order_state: data.order_state,
    ticket_count: data.ticket_count,
    fulfillment_count: data.fulfillment_count,
    refund_count: data.refund_count,
    notification_count: data.notification_count,
  };
}

export async function runScenario(
  scenario: ScenarioDefinition,
  opts: RunnerOptions
): Promise<ScenarioRunResult> {
  const log = opts.onLog ?? (() => {});
  const started_at = new Date().toISOString();
  const webhookUrl = `${opts.merchantBaseUrl}/webhook`;

  // Reset merchant state so runs are reproducible (FR: reproducible scenarios).
  await fetch(`${opts.merchantBaseUrl}/__reset`, { method: "POST" }).catch(() => {});

  log(`Starting checkout for ${scenario.payment.id}`);
  await fetch(`${opts.merchantBaseUrl}/checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      payment_id: scenario.payment.id,
      order_id: scenario.payment.order_id,
      amount: scenario.payment.amount,
    }),
  });

  const deliveries = [];
  for (const eventSpec of scenario.events) {
    const records = await deliverEvent(eventSpec, scenario.payment, {
      webhookUrl,
      onLog: log,
    });
    deliveries.push(...records);
  }

  if (scenario.browser_callback) {
    if (scenario.browser_callback.drop) {
      log("Browser callback DROPPED (simulated lost redirect)");
    } else {
      if (scenario.browser_callback.delay_ms) {
        await new Promise((r) => setTimeout(r, scenario.browser_callback!.delay_ms));
      }
      await fetch(
        `${opts.merchantBaseUrl}/checkout/callback?payment_id=${encodeURIComponent(
          scenario.payment.id
        )}`
      );
      log("Browser callback delivered");
    }
  }

  const finalObservation = await observe(opts.merchantBaseUrl, scenario.payment.id);
  log(
    `Observed final state: tickets=${finalObservation.ticket_count}, ` +
      `order_state=${finalObservation.order_state}, payment_state=${finalObservation.payment_state}`
  );

  const invariant_results = scenario.assertions.map((assertion) =>
    evaluateAssertion(assertion, scenario.severity, finalObservation)
  );

  const completed_at = new Date().toISOString();

  const run: ScenarioRunResult = {
    scenario: scenario.name,
    severity: scenario.severity,
    started_at,
    completed_at,
    payment_id: scenario.payment.id,
    order_id: scenario.payment.order_id,
    deliveries,
    observations: [finalObservation],
    invariant_results,
    verdict: "INCONCLUSIVE",
  };

  run.verdict = computeVerdict(run);

  const firstFailure = invariant_results.find((r) => r.status === "FAIL");
  if (firstFailure) {
    const { explanation, source } = await explainFailureWithAI(firstFailure, run);
    run.likely_cause = explanation.likely_cause;
    run.business_impact = explanation.business_impact;
    run.suggested_fix = explanation.suggested_fix;
    run.explanation_source = source;
  }

  return run;
}

function computeVerdict(run: ScenarioRunResult): Verdict {
  if (run.invariant_results.length === 0) return "INCONCLUSIVE";

  const criticalFailure = run.invariant_results.some(
    (r) => r.status === "FAIL" && (r.severity === "critical" || r.severity === "high")
  );
  if (criticalFailure) return "BLOCKED";

  const anyFailure = run.invariant_results.some((r) => r.status === "FAIL");
  if (anyFailure) return "FAIL";

  return "PASS";
}
