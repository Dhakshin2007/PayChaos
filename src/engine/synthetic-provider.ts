// Synthetic payment-event provider.
//
// Stands in for "Razorpay Test Mode" when no live rzp_test_ credentials
// are configured. Produces deterministic, realistic-shaped webhook
// payloads so scenarios are reproducible without real money — see
// PRD section 11, "Payment layer".

import type { PaymentEventType } from "../types.js";

export interface SyntheticPayment {
  id: string;
  order_id: string;
  amount: number;
}

export function buildWebhookPayload(
  eventType: PaymentEventType,
  payment: SyntheticPayment
) {
  const base = {
    event: eventType,
    created_at: Math.floor(Date.now() / 1000),
    payload: {
      payment: {
        entity: "payment",
        id: payment.id,
        order_id: payment.order_id,
        amount: payment.amount,
        currency: "INR",
        status: mapStatus(eventType),
      },
    },
  };
  return base;
}

function mapStatus(eventType: PaymentEventType): string {
  switch (eventType) {
    case "payment.created":
      return "created";
    case "payment.authorized":
      return "authorized";
    case "payment.captured":
      return "captured";
    case "payment.failed":
      return "failed";
    case "refund.created":
    case "refund.processed":
      return "refunded";
    default:
      return "unknown";
  }
}
