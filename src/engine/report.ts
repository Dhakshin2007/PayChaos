// Report generator (FR-10).
// Masks payment/order identifiers, includes an event timeline, failed
// invariants, and the final release verdict — as Markdown and HTML.

import type { ScenarioRunResult } from "../types.js";

export function maskId(id: string): string {
  if (id.length <= 6) return "*".repeat(id.length);
  const visible = id.slice(-4);
  return `${id.slice(0, id.indexOf("_") + 1)}${"*".repeat(4)}${visible}`;
}

function verdictBadge(verdict: string): string {
  switch (verdict) {
    case "PASS":
      return "✅ PASS";
    case "BLOCKED":
      return "⛔ RELEASE BLOCKED";
    case "FAIL":
      return "❌ FAIL";
    default:
      return "❓ INCONCLUSIVE";
  }
}

export function toMarkdown(run: ScenarioRunResult): string {
  const lines: string[] = [];
  lines.push(`# PayChaos Report — ${run.scenario}`);
  lines.push("");
  lines.push(`**Verdict:** ${verdictBadge(run.verdict)}`);
  lines.push(`**Severity:** ${run.severity}`);
  lines.push(`**Payment:** ${maskId(run.payment_id)}`);
  lines.push(`**Order:** ${maskId(run.order_id)}`);
  lines.push(`**Started:** ${run.started_at}`);
  lines.push(`**Completed:** ${run.completed_at}`);
  lines.push("");

  lines.push(`## Event Timeline`);
  lines.push("");
  lines.push("| # | Event | Status | Latency | Dropped |");
  lines.push("|---|-------|--------|---------|---------|");
  for (const d of run.deliveries) {
    lines.push(
      `| ${d.delivery_number} | ${d.event_type} | ${d.http_status ?? "—"} | ${d.latency_ms}ms | ${d.dropped ? "yes" : "no"} |`
    );
  }
  lines.push("");

  lines.push(`## Invariant Results`);
  lines.push("");
  lines.push("| Invariant | Expected | Actual | Status |");
  lines.push("|-----------|----------|--------|--------|");
  for (const r of run.invariant_results) {
    lines.push(`| ${r.name} | ${r.expected} | ${r.actual} | ${r.status} |`);
  }
  lines.push("");

  if (run.verdict === "BLOCKED" || run.verdict === "FAIL") {
    lines.push(`## Root Cause & Remediation`);
    lines.push("");
    lines.push(`**Likely cause:** ${run.likely_cause}`);
    lines.push("");
    lines.push(`**Business impact:** ${run.business_impact}`);
    lines.push("");
    lines.push(`**Suggested fix:** ${run.suggested_fix}`);
    lines.push("");
  }

  return lines.join("\n");
}

export function toHtml(run: ScenarioRunResult): string {
  const badgeClass =
    run.verdict === "PASS" ? "pass" : run.verdict === "BLOCKED" ? "blocked" : "warn";

  const timelineRows = run.deliveries
    .map(
      (d) => `<tr>
        <td>${d.delivery_number}</td>
        <td>${d.event_type}</td>
        <td>${d.http_status ?? "—"}</td>
        <td>${d.latency_ms}ms</td>
        <td>${d.dropped ? "yes" : "no"}</td>
      </tr>`
    )
    .join("\n");

  const invariantRows = run.invariant_results
    .map(
      (r) => `<tr class="${r.status === "PASS" ? "ok" : "bad"}">
        <td>${r.name}</td>
        <td><code>${r.expected}</code></td>
        <td><code>${r.actual}</code></td>
        <td>${r.status}</td>
      </tr>`
    )
    .join("\n");

  const remediation =
    run.verdict === "BLOCKED" || run.verdict === "FAIL"
      ? `<section class="remediation">
          <h2>Root Cause &amp; Remediation</h2>
          <p><strong>Likely cause:</strong> ${run.likely_cause}</p>
          <p><strong>Business impact:</strong> ${run.business_impact}</p>
          <p><strong>Suggested fix:</strong> ${run.suggested_fix}</p>
        </section>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>PayChaos Report — ${run.scenario}</title>
<style>
  :root {
    --bg: #0b0f19; --panel: #121826; --border: #232b3d;
    --text: #e5e9f0; --muted: #8b93a7;
    --pass: #22c55e; --blocked: #ef4444; --warn: #f59e0b;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 40px 24px; background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  .container { max-width: 860px; margin: 0 auto; }
  h1 { font-size: 22px; margin-bottom: 4px; }
  .meta { color: var(--muted); font-size: 14px; margin-bottom: 24px; }
  .badge {
    display: inline-block; padding: 10px 20px; border-radius: 8px;
    font-weight: 700; font-size: 18px; margin: 12px 0 24px;
  }
  .badge.pass { background: rgba(34,197,94,0.15); color: var(--pass); border: 1px solid var(--pass); }
  .badge.blocked { background: rgba(239,68,68,0.15); color: var(--blocked); border: 1px solid var(--blocked); }
  .badge.warn { background: rgba(245,158,11,0.15); color: var(--warn); border: 1px solid var(--warn); }
  table { width: 100%; border-collapse: collapse; margin: 12px 0 28px; font-size: 14px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 600; }
  tr.ok td:last-child { color: var(--pass); font-weight: 600; }
  tr.bad td:last-child { color: var(--blocked); font-weight: 600; }
  code { background: var(--panel); padding: 2px 6px; border-radius: 4px; font-size: 13px; }
  .remediation { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 20px; }
  .remediation h2 { margin-top: 0; font-size: 16px; }
  .remediation p { margin: 8px 0; line-height: 1.5; font-size: 14px; }
</style>
</head>
<body>
  <div class="container">
    <h1>PayChaos Report — ${run.scenario}</h1>
    <div class="meta">
      Payment ${maskId(run.payment_id)} · Order ${maskId(run.order_id)} · Severity ${run.severity}<br/>
      ${run.started_at} → ${run.completed_at}
    </div>
    <div class="badge ${badgeClass}">${verdictBadge(run.verdict)}</div>

    <h2>Event Timeline</h2>
    <table>
      <thead><tr><th>#</th><th>Event</th><th>HTTP</th><th>Latency</th><th>Dropped</th></tr></thead>
      <tbody>${timelineRows}</tbody>
    </table>

    <h2>Invariant Results</h2>
    <table>
      <thead><tr><th>Invariant</th><th>Expected</th><th>Actual</th><th>Status</th></tr></thead>
      <tbody>${invariantRows}</tbody>
    </table>

    ${remediation}
  </div>
</body>
</html>`;
}
