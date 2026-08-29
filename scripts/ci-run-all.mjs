#!/usr/bin/env node
// Runs every scenario in scenarios/*.yaml against the bundled sample
// merchant app and writes a machine-readable summary for the GitHub
// Action to turn into a PR comment. Exits non-zero if any critical or
// high severity scenario is BLOCKED or FAIL — this is the actual
// release gate; the PR comment is just visibility on top of it.
//
// Usage: node scripts/ci-run-all.mjs [--idempotent]
// Requires `npm run build` to have already produced dist/.

import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SCENARIOS_DIR = path.join(REPO_ROOT, "scenarios");

const { createMerchantApp } = await import(path.join(REPO_ROOT, "dist/merchant/merchant-app.js"));
const { loadScenario } = await import(path.join(REPO_ROOT, "dist/engine/scenario-loader.js"));
const { runScenario } = await import(path.join(REPO_ROOT, "dist/engine/runner.js"));

const idempotent = process.argv.includes("--idempotent");

async function startMerchant() {
  const { app } = createMerchantApp({ idempotent, simulateDbFailureOnce: false, quiet: true });
  return await new Promise((resolve) => {
    const server = app.listen(0, () => {
      const port = server.address().port;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

const files = readdirSync(SCENARIOS_DIR).filter((f) => f.endsWith(".yaml"));
const results = [];
let gateFailed = false;

for (const file of files) {
  const scenario = loadScenario(path.join(SCENARIOS_DIR, file));
  const { server, baseUrl } = await startMerchant();
  try {
    const run = await runScenario(scenario, { merchantBaseUrl: baseUrl });
    results.push({
      scenario: scenario.name,
      severity: scenario.severity,
      verdict: run.verdict,
      likely_cause: run.likely_cause ?? null,
    });
    if (run.verdict !== "PASS" && (scenario.severity === "critical" || scenario.severity === "high")) {
      gateFailed = true;
    }
    console.log(`${run.verdict.padEnd(10)} ${scenario.name} (${scenario.severity})`);
  } finally {
    server.close();
  }
}

writeFileSync(
  path.join(REPO_ROOT, "ci-summary.json"),
  JSON.stringify({ idempotent, generated_at: new Date().toISOString(), results }, null, 2)
);

console.log(`\n${results.filter((r) => r.verdict === "PASS").length}/${results.length} scenarios passed.`);
if (gateFailed) {
  console.log("Release gate: BLOCKED — one or more critical/high scenarios failed.");
  process.exit(1);
} else {
  console.log("Release gate: PASS.");
}
