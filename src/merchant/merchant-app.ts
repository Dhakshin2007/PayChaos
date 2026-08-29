// Sample ticketing merchant application.
//
// This is deliberately small: it exists to give PayChaos something
// realistic to inject chaos against. It implements the "happy path"
// checkout -> payment -> webhook -> fulfillment flow, plus a couple of
// switches that let the demo show a BLOCKED release and then a PASS
// after the bug is fixed.
//
// Run standalone:   node dist/merchant/merchant-app.js
// Toggle the fix:    IDEMPOTENT=true node dist/merchant/merchant-app.js

import express, { type Request, type Response } from "express";
import { MerchantStore } from "./store.js";
import { verifyWebhookSignature } from "../razorpay/adapter.js";

export interface MerchantAppOptions {
  idempotent: boolean;
  /**
   * Simulate one transient DB failure for EVERY event (blunt, app-wide
   * switch — kept for convenience). Prefer per-event `db_failure_once`
   * in a scenario's YAML, which is honored automatically via the
   * X-Simulate-Db-Failure header regardless of this flag.
   */
  simulateDbFailureOnce: boolean;
  port?: number;
  /** Suppress request logging (used when embedded in the runner). */
  quiet?: boolean;
  /**
   * When set, incoming webhooks must carry a valid X-Razorpay-Signature
   * header (HMAC-SHA256 over the raw body with this secret) or they are
   * rejected with 400 — mirrors real Razorpay webhook validation
   * (§15.6). Left undefined in synthetic mode (the default demo path).
   */
  webhookSecret?: string;
}

export function createMerchantApp(opts: MerchantAppOptions) {
  const store = new MerchantStore(opts.idempotent);
  const app = express();
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf.toString("utf-8");
      },
    })
  );

  const log = (...args: unknown[]) => {
    if (!opts.quiet) console.log("[merchant]", ...args);
  };

  // --- Checkout -----------------------------------------------------
  app.post("/checkout", (req: Request, res: Response) => {
    const { payment_id, order_id, amount } = req.body ?? {};
    if (!payment_id || !order_id) {
      return res.status(400).json({ error: "payment_id and order_id required" });
    }
    store.ensurePayment(payment_id, order_id, amount ?? 0);
    log(`checkout started for ${payment_id} / ${order_id}`);
    res.json({ status: "pending", payment_id, order_id });
  });

  // --- Browser callback (client redirect after payment) -------------
  // In a well-built integration this is a *convenience* confirmation
  // path only — the webhook remains the source of truth for
  // fulfillment. PayChaos's "lost callback" scenario simply never
  // calls this endpoint and checks that the order still resolves via
  // the webhook path.
  app.get("/checkout/callback", (req: Request, res: Response) => {
    const payment_id = String(req.query.payment_id ?? "");
    const order = [...store.orders.values()].find(
      (o) => o.payment_id === payment_id
    );
    if (order && order.state === "pending") {
      order.state = "confirmed";
    }
    log(`browser callback received for ${payment_id}`);
    res.json({ status: "ok" });
  });

  // --- Webhook receiver -----------------------------------------------
  // Body shape mirrors a simplified Razorpay-style webhook payload:
  // { event: "payment.captured", payload: { payment: { id, order_id, amount } } }
  app.post("/webhook", (req: Request, res: Response) => {
    // §15.6: validate Razorpay webhook signatures when the app is
    // configured with a real webhook secret (razorpay-test mode).
    if (opts.webhookSecret) {
      const signature = req.headers["x-razorpay-signature"] as string | undefined;
      const rawBody = (req as any).rawBody ?? "";
      if (!verifyWebhookSignature(rawBody, signature, opts.webhookSecret)) {
        log("rejected webhook: invalid or missing X-Razorpay-Signature");
        return res.status(400).json({ error: "invalid webhook signature" });
      }
    }

    const event = req.body?.event as string | undefined;
    const payment = req.body?.payload?.payment;
    const deliveryNumber = Number(req.headers["x-delivery-number"] ?? 1);
    const eventId = String(
      req.headers["x-event-id"] ?? `${event}:${payment?.id}`
    );
    const requestWantsDbFailure = req.headers["x-simulate-db-failure"] === "1";

    if (!event || !payment?.id || !payment?.order_id) {
      return res.status(400).json({ error: "malformed webhook payload" });
    }

    store.ensurePayment(payment.id, payment.order_id, payment.amount ?? 0);

    // Simulated transient DB failure (use case D): first attempt for a
    // given fingerprint fails with 500 and persists nothing. Razorpay
    // (and PayChaos's injector) will retry the webhook, exactly like a
    // real webhook retry policy. Triggered either per-event via the
    // scenario's `db_failure_once: true`, or app-wide via the
    // simulateDbFailureOnce constructor option.
    const dbFingerprint = `db:${event}:${payment.id}:${deliveryNumber}`;
    if (
      (requestWantsDbFailure || opts.simulateDbFailureOnce || store.simulateDbFailureAlways) &&
      store.consumeSimulatedDbFailure(dbFingerprint)
    ) {
      log(`simulated DB failure while processing ${event} for ${payment.id}`);
      return res.status(500).json({ error: "simulated database timeout" });
    }

    const fingerprint = `${event}:${payment.id}:${eventId}`;

    switch (event) {
      case "payment.captured": {
        const paymentRec = store.payments.get(payment.id)!;
        paymentRec.state = "captured";
        const order = store.orders.get(payment.order_id)!;

        // THE BUG (and the fix): whether we check for a prior ticket
        // before creating a new one. When idempotent=false, every
        // webhook delivery creates a new ticket — this is the classic
        // "duplicate webhook -> duplicate fulfillment" bug the PRD
        // describes.
        const alreadyProcessed = store.idempotent && store.hasProcessed(fingerprint);

        if (!alreadyProcessed) {
          store.tickets.push({
            ticket_id: `tkt_${store.tickets.length + 1}`,
            payment_id: payment.id,
            order_id: payment.order_id,
            event_id: eventId,
            created_at: new Date().toISOString(),
          });
          store.notifications.push({
            payment_id: payment.id,
            channel: "email",
            sent_at: new Date().toISOString(),
          });
          store.markProcessed(fingerprint);
          log(`ticket issued for ${payment.id} (delivery #${deliveryNumber})`);
        } else {
          log(
            `duplicate ${event} for ${payment.id} ignored (idempotent mode) — delivery #${deliveryNumber}`
          );
        }

        order.state = "confirmed";
        break;
      }

      case "payment.failed": {
        const paymentRec = store.payments.get(payment.id)!;
        // Out-of-order safety: don't downgrade a payment we've already
        // seen captured.
        if (paymentRec.state !== "captured") {
          paymentRec.state = "failed";
          const order = store.orders.get(payment.order_id)!;
          order.state = "failed";
        }
        break;
      }

      case "refund.created":
      case "refund.processed": {
        const alreadyRefunded = store.idempotent && store.hasProcessed(fingerprint);
        if (!alreadyRefunded) {
          store.refunds.push({
            refund_id: `rfnd_${store.refunds.length + 1}`,
            payment_id: payment.id,
            created_at: new Date().toISOString(),
          });
          store.markProcessed(fingerprint);
          log(`refund recorded for ${payment.id}`);
        } else {
          log(`duplicate refund request for ${payment.id} ignored (idempotent mode)`);
        }
        break;
      }

      default:
        log(`unhandled event type: ${event}`);
    }

    res.status(200).json({ status: "received" });
  });

  // --- State inspection (used by the PayChaos observer) --------------
  app.get("/state", (req: Request, res: Response) => {
    const payment_id = String(req.query.payment_id ?? "");
    const payment = store.payments.get(payment_id);
    const order = payment ? store.orders.get(payment.order_id) : undefined;
    res.json({
      payment_id,
      payment_state: payment?.state ?? "unknown",
      order_id: order?.order_id ?? null,
      order_state: order?.state ?? "unknown",
      ticket_count: store.ticketCount(payment_id),
      fulfillment_count: store.ticketCount(payment_id), // 1 ticket == 1 fulfillment in this domain
      refund_count: store.refundCount(payment_id),
      notification_count: store.notificationCount(payment_id),
    });
  });

  app.post("/__reset", (_req: Request, res: Response) => {
    store.reset();
    res.json({ status: "reset" });
  });

  // Runtime config toggle — lets a long-lived instance (e.g. the
  // dashboard) flip the idempotency fix on/off and rerun a scenario
  // without restarting the process.
  app.post("/__config", (req: Request, res: Response) => {
    if (typeof req.body?.idempotent === "boolean") {
      store.idempotent = req.body.idempotent;
    }
    if (typeof req.body?.simulateDbFailureAlways === "boolean") {
      store.simulateDbFailureAlways = req.body.simulateDbFailureAlways;
    }
    res.json({
      idempotent: store.idempotent,
      simulateDbFailureAlways: store.simulateDbFailureAlways,
    });
  });

  app.get("/__health", (_req: Request, res: Response) => {
    res.json({ status: "ok", idempotent: store.idempotent });
  });

  return { app, store };
}

// Allow running standalone: `node dist/merchant/merchant-app.js`
if (import.meta.url === `file://${process.argv[1]}`) {
  const idempotent = process.env.IDEMPOTENT === "true";
  const port = Number(process.env.PORT ?? 4001);
  const { app } = createMerchantApp({
    idempotent,
    simulateDbFailureOnce: process.env.SIMULATE_DB_FAILURE === "true",
    port,
  });
  app.listen(port, () => {
    console.log(
      `[merchant] sample ticketing app listening on :${port} ` +
        `(idempotent=${idempotent}) — SAFE MODE, no real money used.`
    );
  });
}
