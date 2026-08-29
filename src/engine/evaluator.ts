// Deterministic invariant evaluator.
//
// PRD risk mitigation: "Use deterministic invariant evaluation. Use AI
// only for explanation." This module contains zero AI/LLM calls — it
// parses a small, fixed expression grammar and evaluates it against an
// observed merchant state snapshot. Nothing here decides financial
// outcomes non-deterministically.
//
// Supported grammar:
//   FUNC(payment_id) OP VALUE
// where FUNC in {tickets, fulfillments, refunds, notifications,
//                order_state, payment_state}
//       OP   in { ==, !=, >=, <=, >, < }
//       VALUE is a number or a quoted string

import type { AssertionSpec, InvariantResult, ObservationSnapshot } from "../types.js";

type MetricFn = (obs: ObservationSnapshot) => number | string;

const METRICS: Record<string, MetricFn> = {
  tickets: (o) => o.ticket_count,
  fulfillments: (o) => o.fulfillment_count,
  refunds: (o) => o.refund_count,
  notifications: (o) => o.notification_count,
  order_state: (o) => o.order_state,
  payment_state: (o) => o.payment_state,
};

const EXPR_RE = /^\s*([a-zA-Z_]+)\(\s*payment_id\s*\)\s*(==|!=|>=|<=|>|<)\s*("?[^"]*"?|\S+)\s*$/;

export function evaluateAssertion(
  assertion: AssertionSpec,
  severity: InvariantResult["severity"],
  finalObservation: ObservationSnapshot | undefined
): InvariantResult {
  const explanationPrefix = `Assertion "${assertion.expression}"`;

  if (!finalObservation) {
    return {
      name: assertion.name,
      expression: assertion.expression,
      severity,
      expected: assertion.expression,
      actual: "no observation captured",
      status: "FAIL",
      explanation: `${explanationPrefix} could not be evaluated: no final state was observed.`,
    };
  }

  const match = assertion.expression.match(EXPR_RE);
  if (!match) {
    return {
      name: assertion.name,
      expression: assertion.expression,
      severity,
      expected: assertion.expression,
      actual: "unparseable expression",
      status: "FAIL",
      explanation: `${explanationPrefix} could not be parsed by the deterministic evaluator.`,
    };
  }

  const [, fnName, op, rawValue] = match;
  const metricFn = METRICS[fnName];
  if (!metricFn) {
    return {
      name: assertion.name,
      expression: assertion.expression,
      severity,
      expected: assertion.expression,
      actual: `unknown metric "${fnName}"`,
      status: "FAIL",
      explanation: `${explanationPrefix} references an unknown metric "${fnName}".`,
    };
  }

  const actual = metricFn(finalObservation);
  const expected = parseValue(rawValue);
  const pass = compare(actual, op, expected);

  return {
    name: assertion.name,
    expression: assertion.expression,
    severity,
    expected: `${fnName}(payment_id) ${op} ${rawValue}`,
    actual: `${fnName}(payment_id) == ${JSON.stringify(actual)}`,
    status: pass ? "PASS" : "FAIL",
    explanation: pass
      ? `${explanationPrefix} held: observed ${JSON.stringify(actual)}.`
      : `${explanationPrefix} was violated: expected ${op} ${rawValue}, observed ${JSON.stringify(actual)}.`,
  };
}

function parseValue(raw: string): number | string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  const num = Number(trimmed);
  return Number.isNaN(num) ? trimmed : num;
}

function compare(actual: number | string, op: string, expected: number | string): boolean {
  switch (op) {
    case "==":
      return actual === expected;
    case "!=":
      return actual !== expected;
    case ">":
      return Number(actual) > Number(expected);
    case "<":
      return Number(actual) < Number(expected);
    case ">=":
      return Number(actual) >= Number(expected);
    case "<=":
      return Number(actual) <= Number(expected);
    default:
      return false;
  }
}
