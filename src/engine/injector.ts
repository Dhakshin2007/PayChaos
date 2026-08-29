// Failure injector.
//
// Takes a single logical event and actually delivers it (zero or more
// times, with configurable delay/latency/drop) to the merchant's
// webhook endpoint — implementing FR-4/FR-5 from the PRD.

import type { DeliveryRecord, PaymentEventSpec } from "../types.js";
import { buildWebhookPayload, type SyntheticPayment } from "./synthetic-provider.js";

export interface InjectorOptions {
  webhookUrl: string;
  onLog?: (line: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function deliverEvent(
  spec: PaymentEventSpec,
  payment: SyntheticPayment,
  opts: InjectorOptions
): Promise<DeliveryRecord[]> {
  const deliveries: DeliveryRecord[] = [];
  const count = spec.drop ? 0 : Math.max(1, spec.delivery_count ?? 1);

  if (spec.drop) {
    opts.onLog?.(`DROPPED ${spec.type} for ${payment.id} (simulated lost event)`);
    deliveries.push({
      event_type: spec.type,
      delivery_number: 1,
      delivered_at: new Date().toISOString(),
      http_status: null,
      latency_ms: 0,
      dropped: true,
    });
    return deliveries;
  }

  if (spec.delay_ms) {
    opts.onLog?.(`Delaying ${spec.type} for ${payment.id} by ${spec.delay_ms}ms`);
    await sleep(spec.delay_ms);
  }

  const payload = buildWebhookPayload(spec.type, payment);

  // A real payment gateway assigns ONE event id to a logical event and
  // reuses it across redeliveries/retries of that same event — that's
  // precisely what lets a well-built webhook handler recognize "I've
  // seen this before" and stay idempotent. Each *delivery_number* here
  // represents a redelivery of the same logical event, so they all
  // share this event id.
  const eventId = `${spec.type}:${payment.id}:${Date.now()}`;

  for (let i = 1; i <= count; i++) {
    if (spec.http_latency_ms) {
      await sleep(spec.http_latency_ms);
    }

    const start = Date.now();
    let httpStatus: number | null = null;
    let error: string | undefined;

    // Simple retry loop: a real webhook sender retries on 5xx, which
    // is what lets use case D (DB timeout) self-heal.
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(opts.webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Delivery-Number": String(i),
            "X-Event-Id": eventId,
            ...(spec.db_failure_once ? { "X-Simulate-Db-Failure": "1" } : {}),
          },
          body: JSON.stringify(payload),
        });
        httpStatus = res.status;
        if (res.status < 500) break; // only retry on server errors
        opts.onLog?.(
          `Webhook attempt ${attempt} for ${spec.type} #${i} got ${res.status}, retrying...`
        );
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
    }

    const latency = Date.now() - start;
    deliveries.push({
      event_type: spec.type,
      delivery_number: i,
      delivered_at: new Date().toISOString(),
      http_status: httpStatus,
      latency_ms: latency,
      dropped: false,
      error,
    });
    opts.onLog?.(
      `Delivered ${spec.type} #${i} for ${payment.id} -> HTTP ${httpStatus ?? "ERR"} (${latency}ms)`
    );
  }

  return deliveries;
}
