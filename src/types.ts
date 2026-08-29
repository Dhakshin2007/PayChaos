// PayChaos — shared types

export type PaymentEventType =
  | "payment.created"
  | "payment.authorized"
  | "payment.captured"
  | "payment.failed"
  | "refund.created"
  | "refund.processed";

export interface PaymentEventSpec {
  type: PaymentEventType;
  delivery_count?: number;      // how many times to deliver this event (duplicate injection)
  delay_ms?: number;            // delay before first delivery (delayed injection)
  drop?: boolean;                // simulate a lost/dropped delivery entirely
  http_latency_ms?: number;     // simulated network latency per delivery
  db_failure_once?: boolean;    // ask merchant app to simulate one DB failure on this delivery
}

export interface ScenarioDefinition {
  name: string;
  description?: string;
  severity: "critical" | "high" | "medium" | "low";
  /** Shown on the scenario library card (Screen 2). */
  difficulty?: "beginner" | "intermediate" | "advanced";
  /** Rough expected wall-clock duration in seconds, for the card. */
  estimated_duration_seconds?: number;
  payment: {
    id: string;
    order_id: string;
    amount: number;
  };
  events: PaymentEventSpec[];
  assertions: AssertionSpec[];
  // If true, also fires the browser callback path (used for lost-callback scenario)
  browser_callback?: {
    drop: boolean;
    delay_ms?: number;
  };
}

export interface AssertionSpec {
  name: string;
  expression: string; // e.g. "tickets(payment_id) == 1"
}

export interface DeliveryRecord {
  event_type: PaymentEventType;
  delivery_number: number;
  delivered_at: string;
  http_status: number | null;
  latency_ms: number;
  dropped: boolean;
  error?: string;
}

export interface ObservationSnapshot {
  source: "merchant_state";
  observed_at: string;
  payment_id: string;
  order_id: string;
  payment_state: string;
  order_state: string;
  ticket_count: number;
  fulfillment_count: number;
  refund_count: number;
  notification_count: number;
}

export type InvariantStatus = "PASS" | "FAIL";

export interface InvariantResult {
  name: string;
  expression: string;
  severity: ScenarioDefinition["severity"];
  expected: string;
  actual: string;
  status: InvariantStatus;
  explanation: string;
}

export type Verdict = "PASS" | "FAIL" | "BLOCKED" | "INCONCLUSIVE";

export interface ScenarioRunResult {
  scenario: string;
  severity: ScenarioDefinition["severity"];
  started_at: string;
  completed_at: string;
  payment_id: string;
  order_id: string;
  deliveries: DeliveryRecord[];
  observations: ObservationSnapshot[];
  invariant_results: InvariantResult[];
  verdict: Verdict;
  likely_cause?: string;
  business_impact?: string;
  suggested_fix?: string;
  /** Whether the explanation above came from a live AI call or the deterministic template fallback. Never affects verdict. */
  explanation_source?: "ai" | "deterministic";
}
