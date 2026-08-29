// Razorpay Test Mode adapter.
//
// This module implements the two pieces of real Razorpay integration
// that are safe to ship without a live network path to api.razorpay.com
// from every environment: (1) rejecting production credentials outright
// (FR-2, §15.1) and (2) verifying webhook signatures the way Razorpay
// actually signs them (§15.6), so a merchant app wired to real
// `rzp_test_` webhooks gets real signature validation, not a stub.
//
// `createTestOrder` is a thin, honest wrapper around the real Razorpay
// Orders API for projects that *do* have network access to Razorpay —
// it is not exercised by the bundled demo, which runs entirely against
// the synthetic provider so the hackathon demo has zero external
// dependencies and zero flakiness.

import { createHmac, timingSafeEqual } from "node:crypto";

export type RazorpayMode = "synthetic" | "razorpay-test";

/**
 * FR-2 / §15.1: production keys must be rejected outright. Razorpay key
 * ids/secrets are prefixed `rzp_live_` (production) or `rzp_test_` (test
 * mode). Anything else is treated as invalid rather than guessed at.
 */
export function assertTestModeKey(keyId: string): void {
  if (keyId.startsWith("rzp_live_")) {
    throw new Error(
      "Refusing to configure PayChaos with a live Razorpay key (rzp_live_...). " +
        "PayChaos only ever runs against test-mode or synthetic credentials — see PRD §15.1."
    );
  }
  if (!keyId.startsWith("rzp_test_")) {
    throw new Error(
      `"${keyId}" does not look like a Razorpay test key (expected rzp_test_...). ` +
        `Refusing to proceed rather than silently guessing the mode.`
    );
  }
}

/**
 * Verifies a Razorpay webhook signature per Razorpay's documented scheme:
 * HMAC-SHA256 of the raw request body, using the webhook secret, hex
 * encoded, compared to the `X-Razorpay-Signature` header.
 *
 * https://razorpay.com/docs/webhooks/validate-test/
 */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  webhookSecret: string
): boolean {
  if (!signatureHeader) return false;
  const expected = createHmac("sha256", webhookSecret).update(rawBody).digest("hex");

  const a = Buffer.from(expected, "utf-8");
  const b = Buffer.from(signatureHeader, "utf-8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface RazorpayTestOrder {
  id: string;
  amount: number;
  currency: string;
  status: string;
}

/**
 * Creates a real test-mode order via the Razorpay Orders API.
 *
 * Requires network access to api.razorpay.com, which is intentionally
 * NOT part of this project's demo path (the bundled `demo`/`run`
 * commands never call this). Wire it in once you have `rzp_test_`
 * credentials and a reachable Razorpay account — see README
 * "Connecting real Razorpay Test Mode".
 */
export async function createTestOrder(
  keyId: string,
  keySecret: string,
  amount: number,
  currency = "INR"
): Promise<RazorpayTestOrder> {
  assertTestModeKey(keyId);
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  const res = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ amount, currency, payment_capture: 1 }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Razorpay order creation failed: HTTP ${res.status} ${text}`);
  }
  return (await res.json()) as RazorpayTestOrder;
}
