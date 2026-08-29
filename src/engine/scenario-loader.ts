import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import type { ScenarioDefinition } from "../types.js";

export function loadScenario(path: string): ScenarioDefinition {
  const raw = readFileSync(path, "utf-8");
  const parsed = load(raw) as ScenarioDefinition;

  if (!parsed.name) throw new Error(`Scenario at ${path} is missing "name"`);
  if (!parsed.payment?.id || !parsed.payment?.order_id) {
    throw new Error(`Scenario "${parsed.name}" is missing payment.id / payment.order_id`);
  }
  if (!Array.isArray(parsed.events) || parsed.events.length === 0) {
    throw new Error(`Scenario "${parsed.name}" must define at least one event`);
  }
  if (!Array.isArray(parsed.assertions) || parsed.assertions.length === 0) {
    throw new Error(`Scenario "${parsed.name}" must define at least one assertion`);
  }
  if (!parsed.severity) parsed.severity = "critical";

  return parsed;
}
