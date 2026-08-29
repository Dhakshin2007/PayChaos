// AI scenario generator: turns a plain-English description of a chaos
// scenario into a scenario YAML that runs through the SAME deterministic
// engine as every hand-written scenario. The model only authors the
// spec; it never executes, evaluates, or decides anything about it —
// once generated, the scenario is just YAML like any other, subject to
// the exact same loadScenario() validation and evaluator.ts logic.
//
// Two paths, same output shape:
//  - AI path (ANTHROPIC_API_KEY set): Claude drafts the YAML directly.
//  - Heuristic path (no key, or the AI call fails/produces something
//    invalid): a small keyword/regex parser handles the common cases
//    ("duplicate the captured webhook twice", "delay it by 5 seconds",
//    "drop the callback", "simulate a database timeout"), so the
//    feature still works with zero setup — this matters because a
//    judge trying it without an API key configured should still see
//    something real happen, not a dead end.

import { load as yamlLoad } from "js-yaml";
import { callAiModel, hasApiKey, activeProvider } from "../ai/client.js";
import type { PaymentEventSpec, PaymentEventType, ScenarioDefinition } from "../types.js";

export interface GenerationResult {
  scenario: ScenarioDefinition;
  source: "ai" | "heuristic";
  notes: string[];
}

const SCHEMA_DOC = `
Scenario YAML schema (all fields required unless marked optional):

name: string (lowercase, hyphenated, unique-ish)
description: string (optional, 1-3 sentences)
severity: critical | high | medium | low
difficulty: beginner | intermediate | advanced (optional)
estimated_duration_seconds: number (optional)
payment:
  id: string, must start with "pay_test_"
  order_id: string, must start with "order_test_"
  amount: number (paise, e.g. 49900 = ₹499.00)
events:
  - type: payment.created | payment.authorized | payment.captured | payment.failed | refund.created | refund.processed
    delivery_count: number (optional, default 1) — how many times this event is delivered (use >1 for "duplicate"/"replay")
    delay_ms: number (optional) — delay before delivering, in milliseconds
    drop: boolean (optional) — if true, this event is never delivered at all ("lost"/"dropped")
    db_failure_once: boolean (optional) — simulate one transient database failure on first delivery, then succeed on retry
browser_callback: (optional)
  drop: boolean
  delay_ms: number (optional)
assertions:
  - name: string (short id, e.g. "exactly-one-ticket")
    expression: string, one of these forms:
      tickets(payment_id) == 1
      fulfillments(payment_id) == 1
      refunds(payment_id) == 1
      notifications(payment_id) >= 1
      order_state(payment_id) != "failed"
      payment_state(payment_id) == "captured"
`.trim();

function buildPrompt(description: string): { system: string; user: string } {
  const system =
    "You generate PayChaos chaos-testing scenario YAML files from a plain-English description " +
    "of a payment failure mode to test. You do not decide whether the scenario passes or fails " +
    "— you only author a valid scenario spec that a separate deterministic engine will execute " +
    "and evaluate. Follow the schema exactly. Respond with ONLY the YAML content, no markdown " +
    "code fences, no commentary.\n\n" +
    SCHEMA_DOC;

  const user = `Generate a scenario for: "${description}"\n\nUse a unique payment id like pay_test_gen${Date.now().toString().slice(-6)} and matching order id order_test_gen${Date.now().toString().slice(-6)}. Pick sensible default assertions if none are implied (usually exactly-one-ticket and exactly-one-fulfillment for duplicate/replay scenarios).`;

  return { system, user };
}

function validateScenarioShape(obj: unknown): obj is ScenarioDefinition {
  const s = obj as ScenarioDefinition;
  return !!(
    s &&
    typeof s.name === "string" &&
    s.payment?.id &&
    s.payment?.order_id &&
    Array.isArray(s.events) &&
    s.events.length > 0 &&
    Array.isArray(s.assertions) &&
    s.assertions.length > 0
  );
}

async function generateWithAi(description: string): Promise<ScenarioDefinition | null> {
  const { system, user } = buildPrompt(description);
  const raw = await callAiModel({ system, user, maxTokens: 800 });
  if (!raw) return null;

  try {
    const cleaned = raw.replace(/^```ya?ml\s*|```\s*$/g, "").trim();
    const parsed = yamlLoad(cleaned);
    if (validateScenarioShape(parsed)) {
      if (!parsed.severity) parsed.severity = "high";
      return parsed;
    }
    console.error("[ai] generated scenario failed shape validation, falling back to heuristic");
  } catch (e) {
    console.error(`[ai] generated scenario was not valid YAML, falling back to heuristic: ${e instanceof Error ? e.message : e}`);
  }
  return null;
}

// --- Heuristic fallback ----------------------------------------------

const EVENT_KEYWORDS: [RegExp, PaymentEventType][] = [
  [/\brefund/i, "refund.created"],
  [/\bfail(ed|ure)?\b/i, "payment.failed"],
  [/\bauthoriz/i, "payment.authorized"],
  [/\bcaptur/i, "payment.captured"],
];

function detectEventType(text: string): PaymentEventType {
  for (const [re, type] of EVENT_KEYWORDS) {
    if (re.test(text)) return type;
  }
  return "payment.captured"; // most common default
}

function detectDeliveryCount(text: string): number | undefined {
  const numWord = text.match(/\b(twice|three times|four times|five times)\b/i);
  if (numWord) {
    const map: Record<string, number> = { twice: 2, "three times": 3, "four times": 4, "five times": 5 };
    return map[numWord[1].toLowerCase()];
  }
  const numeric = text.match(/\b(\d+)\s*(times|deliveries|copies)\b/i);
  if (numeric) return Math.min(10, Math.max(1, parseInt(numeric[1], 10)));
  if (/\bduplicat(e|ed|ion)\b|\bretr(y|ied)\b|\breplay(ed)?\b/i.test(text)) return 2;
  return undefined;
}

function detectDelayMs(text: string): number | undefined {
  const match = text.match(/(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s\b|secs?|seconds?|min|minutes?)/i);
  if (!match) {
    if (/\blate\b|\bdelay(ed)?\b|\bslow\b/i.test(text)) return 3000; // sensible default
    return undefined;
  }
  const value = parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  if (unit.startsWith("ms")) return Math.round(value);
  if (unit.startsWith("min")) return Math.round(value * 60_000);
  return Math.round(value * 1000);
}

function detectDrop(text: string): boolean {
  return /\bdrop(ped)?\b|\blost\b|\bnever arrives?\b|\bnever reaches?\b|\bmissing\b/i.test(text);
}

function detectDbFailure(text: string): boolean {
  return /\bdatabase\b|\bdb\b|\btimeout\b|\btransient\b/i.test(text);
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .split("-")
      .slice(0, 6)
      .join("-") || "generated-scenario"
  );
}

function generateWithHeuristic(description: string): { scenario: ScenarioDefinition; notes: string[] } {
  const notes: string[] = [];
  const eventType = detectEventType(description);
  notes.push(`Detected event type: ${eventType}`);

  const event: PaymentEventSpec = { type: eventType };

  const deliveryCount = detectDeliveryCount(description);
  if (deliveryCount) {
    event.delivery_count = deliveryCount;
    notes.push(`Detected duplicate delivery: ${deliveryCount}x`);
  }

  const drop = detectDrop(description);
  if (drop) {
    event.drop = true;
    notes.push("Detected dropped/lost event");
  } else {
    const delay = detectDelayMs(description);
    if (delay) {
      event.delay_ms = delay;
      notes.push(`Detected delay: ${delay}ms`);
    }
  }

  const dbFailure = detectDbFailure(description);
  if (dbFailure) {
    event.db_failure_once = true;
    notes.push("Detected database-failure simulation");
  }

  if (notes.length === 1) {
    notes.push("No specific chaos keywords matched beyond event type — generated as a near-baseline scenario. Consider phrases like \"duplicate\", \"delay by Ns\", \"drop\", or \"database timeout\" for more targeted chaos.");
  }

  const suffix = Date.now().toString().slice(-6);
  const isRefund = eventType.startsWith("refund");
  const assertions = isRefund
    ? [{ name: "single-refund", expression: "refunds(payment_id) == 1" }]
    : [
        { name: "exactly-one-ticket", expression: "tickets(payment_id) == 1" },
        { name: "exactly-one-fulfillment", expression: "fulfillments(payment_id) == 1" },
      ];

  const scenario: ScenarioDefinition = {
    name: `${slugify(description)}-${suffix}`,
    description: `Auto-generated (heuristic mode, no API key configured) from: "${description.trim()}"`,
    severity: "high",
    difficulty: "intermediate",
    estimated_duration_seconds: event.delay_ms ? Math.ceil(event.delay_ms / 1000) + 1 : 2,
    payment: {
      id: `pay_test_gen${suffix}`,
      order_id: `order_test_gen${suffix}`,
      amount: 49900,
    },
    events: [event],
    assertions,
  };

  return { scenario, notes };
}

export async function generateScenarioFromText(description: string): Promise<GenerationResult> {
  if (hasApiKey()) {
    const aiResult = await generateWithAi(description);
    if (aiResult) {
      return { scenario: aiResult, source: "ai", notes: [`Generated by ${activeProvider() === "gemini" ? "Gemini" : "Claude"} from your description.`] };
    }
    // fall through to heuristic on any AI failure
  }
  const { scenario, notes } = generateWithHeuristic(description);
  return { scenario, source: "heuristic", notes };
}
