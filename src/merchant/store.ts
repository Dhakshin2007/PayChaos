// In-memory data store for the sample ticketing merchant app.
// This stands in for "merchant database, fulfillment service, refund
// service, and notification system" from the PRD problem statement.

export interface PaymentRecord {
  payment_id: string;
  order_id: string;
  amount: number;
  state: "created" | "authorized" | "captured" | "failed";
}

export interface OrderRecord {
  order_id: string;
  payment_id: string;
  state: "pending" | "confirmed" | "failed";
}

export interface TicketRecord {
  ticket_id: string;
  payment_id: string;
  order_id: string;
  event_id: string; // the id/delivery-fingerprint that triggered creation
  created_at: string;
}

export interface RefundRecord {
  refund_id: string;
  payment_id: string;
  created_at: string;
}

export interface NotificationRecord {
  payment_id: string;
  channel: "email";
  sent_at: string;
}

export interface ProcessedEventLog {
  fingerprint: string; // payment_id + event_type (+ optional idempotency key)
}

export class MerchantStore {
  payments = new Map<string, PaymentRecord>();
  orders = new Map<string, OrderRecord>();
  tickets: TicketRecord[] = [];
  refunds: RefundRecord[] = [];
  notifications: NotificationRecord[] = [];

  /** Idempotency ledger — only consulted when idempotent mode is on. */
  private processedFingerprints = new Set<string>();

  /** Tracks whether we've already injected one simulated DB failure per fingerprint. */
  private dbFailureConsumed = new Set<string>();

  /** Mutable at runtime (dashboard "toggle fix and rerun" control). */
  simulateDbFailureAlways = false;

  constructor(public idempotent: boolean) {}

  reset() {
    this.payments.clear();
    this.orders.clear();
    this.tickets = [];
    this.refunds = [];
    this.notifications = [];
    this.processedFingerprints.clear();
    this.dbFailureConsumed.clear();
  }

  ensurePayment(payment_id: string, order_id: string, amount: number) {
    if (!this.payments.has(payment_id)) {
      this.payments.set(payment_id, {
        payment_id,
        order_id,
        amount,
        state: "created",
      });
    }
    if (!this.orders.has(order_id)) {
      this.orders.set(order_id, { order_id, payment_id, state: "pending" });
    }
  }

  hasProcessed(fingerprint: string): boolean {
    return this.processedFingerprints.has(fingerprint);
  }

  markProcessed(fingerprint: string) {
    this.processedFingerprints.add(fingerprint);
  }

  /**
   * Returns true exactly once per fingerprint — used to simulate a single
   * transient database failure on the first attempt (use case D).
   */
  consumeSimulatedDbFailure(fingerprint: string): boolean {
    if (this.dbFailureConsumed.has(fingerprint)) return false;
    this.dbFailureConsumed.add(fingerprint);
    return true;
  }

  ticketCount(payment_id: string): number {
    return this.tickets.filter((t) => t.payment_id === payment_id).length;
  }

  refundCount(payment_id: string): number {
    return this.refunds.filter((r) => r.payment_id === payment_id).length;
  }

  notificationCount(payment_id: string): number {
    return this.notifications.filter((n) => n.payment_id === payment_id)
      .length;
  }
}
