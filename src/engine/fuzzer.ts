// Chaos fuzzer.
//
// Hand-written scenarios (scenarios/*.yaml) each test ONE specific
// failure mode. The fuzzer instead takes a scenario's payment/event
// type/assertions as a template and sweeps a matrix of chaos
// parameters — delivery count, delay, drop, simulated DB failure —
// running each variation through the exact same injector/runner/
// evaluator as a normal `paychaos run`. Nothing new is trusted here:
// every variation is just another deterministic scenario run.

import { randomUUID } from "node:crypto";
import type { PaymentEventSpec, ScenarioDefinition } from "../types.js";
import { runScenario } from "./runner.js";

export interface FuzzVariation {
  label: string;
  overrides: Partial<PaymentEventSpec>;
}

/**
 * A deliberately small, hand-picked matrix rather than a full
 * cross-product — enough to cover the realistic failure combinations
 * (duplicate at various counts, delay at various lengths, drop,
 * simulated DB failure, and two combined cases) while keeping a full
 * fuzz run under ~15 seconds for a live demo.
 */
export function buildFuzzMatrix(): FuzzVariation[] {
  return [
    { label: "baseline (1 delivery)", overrides: { delivery_count: 1 } },
    { label: "duplicate x2", overrides: { delivery_count: 2 } },
    { label: "duplicate x3", overrides: { delivery_count: 3 } },
    { label: "duplicate x5", overrides: { delivery_count: 5 } },
    { label: "delay 500ms", overrides: { delay_ms: 500 } },
    { label: "delay 2000ms", overrides: { delay_ms: 2000 } },
    { label: "dropped entirely", overrides: { drop: true } },
    { label: "simulated DB failure once", overrides: { db_failure_once: true } },
    { label: "duplicate x2 + delay 500ms", overrides: { delivery_count: 2, delay_ms: 500 } },
    { label: "duplicate x2 + DB failure", overrides: { delivery_count: 2, db_failure_once: true } },
  ];
}

export interface FuzzVariationOutcome {
  label: string;
  overrides: Partial<PaymentEventSpec>;
  verdict: string;
  failed_invariants: string[];
  duration_ms: number;
}

export interface FuzzRunOutput {
  base_scenario: string;
  started_at: string;
  completed_at: string;
  variations: FuzzVariationOutcome[];
}

export async function runFuzz(
  baseScenario: ScenarioDefinition,
  merchantBaseUrl: string,
  onLog?: (line: string) => void
): Promise<FuzzRunOutput> {
  const started_at = new Date().toISOString();
  const matrix = buildFuzzMatrix();
  const baseEventType = baseScenario.events[0]?.type ?? "payment.captured";
  const outcomes: FuzzVariationOutcome[] = [];

  let i = 0;
  for (const variation of matrix) {
    i++;
    onLog?.(`[${i}/${matrix.length}] Running variation: ${variation.label}`);
    const t0 = Date.now();

    const suffix = randomUUID().slice(0, 6);
    const variantScenario: ScenarioDefinition = {
      ...baseScenario,
      name: `${baseScenario.name}__fuzz_${i}`,
      payment: {
        ...baseScenario.payment,
        id: `${baseScenario.payment.id}_${suffix}`,
        order_id: `${baseScenario.payment.order_id}_${suffix}`,
      },
      events: [{ type: baseEventType, ...variation.overrides }],
    };

    try {
      const run = await runScenario(variantScenario, { merchantBaseUrl });
      outcomes.push({
        label: variation.label,
        overrides: variation.overrides,
        verdict: run.verdict,
        failed_invariants: run.invariant_results.filter((r) => r.status === "FAIL").map((r) => r.name),
        duration_ms: Date.now() - t0,
      });
      onLog?.(`  -> ${run.verdict}`);
    } catch (e) {
      outcomes.push({
        label: variation.label,
        overrides: variation.overrides,
        verdict: "ERROR",
        failed_invariants: [],
        duration_ms: Date.now() - t0,
      });
      onLog?.(`  -> ERROR: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return {
    base_scenario: baseScenario.name,
    started_at,
    completed_at: new Date().toISOString(),
    variations: outcomes,
  };
}
