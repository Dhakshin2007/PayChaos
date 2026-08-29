#!/usr/bin/env node
import { Command } from "commander";
import { readdirSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMerchantApp } from "./merchant/merchant-app.js";
import { loadScenario } from "./engine/scenario-loader.js";
import { runScenario } from "./engine/runner.js";
import { toMarkdown, toHtml, maskId } from "./engine/report.js";
import type { ScenarioRunResult } from "./types.js";
import {
  openDb,
  createProject,
  listProjects,
  saveRun,
  listRuns,
  releaseSummary,
  verifyAuditTrail,
  _tamperDemo,
  saveFuzzRun,
  listFuzzRuns,
  getFuzzRun,
} from "./db.js";
import { assertTestModeKey } from "./razorpay/adapter.js";
import { startDashboard } from "./dashboard/server.js";
import { runFuzz, buildFuzzMatrix } from "./engine/fuzzer.js";
import { generateScenarioFromText } from "./engine/ai-scenario-generator.js";
import { activeProvider } from "./ai/client.js";
import { writeFileSync as fsWriteFileSync } from "node:fs";
import { dump as yamlDump } from "js-yaml";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const SCENARIOS_DIR = path.join(REPO_ROOT, "scenarios");
const REPORTS_DIR = path.join(REPO_ROOT, "reports");
const DB_PATH = path.join(REPO_ROOT, "data", "paychaos.sqlite");

const RESET = "\x1b[0m";
const colors: Record<string, string> = {
  PASS: "\x1b[32m",
  BLOCKED: "\x1b[31m",
  FAIL: "\x1b[31m",
  INCONCLUSIVE: "\x1b[33m",
};
function paint(s: string, verdict: string) {
  return `${colors[verdict] ?? ""}${s}${RESET}`;
}

async function startMerchant(idempotent: boolean, simulateDbFailure: boolean, quiet = true) {
  const { app, store } = createMerchantApp({
    idempotent,
    simulateDbFailureOnce: simulateDbFailure,
    quiet,
  });
  return await new Promise<{ server: import("http").Server; baseUrl: string; store: typeof store }>(
    (resolve) => {
      const server = app.listen(0, () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 4001;
        resolve({ server, baseUrl: `http://127.0.0.1:${port}`, store });
      });
    }
  );
}

function writeReports(run: ScenarioRunResult) {
  mkdirSync(REPORTS_DIR, { recursive: true });
  const mdPath = path.join(REPORTS_DIR, `${run.scenario}.md`);
  const htmlPath = path.join(REPORTS_DIR, `${run.scenario}.html`);
  writeFileSync(mdPath, toMarkdown(run), "utf-8");
  writeFileSync(htmlPath, toHtml(run), "utf-8");
  return { mdPath, htmlPath };
}

function printSummary(run: ScenarioRunResult) {
  const verdictLabel =
    run.verdict === "BLOCKED" ? "RELEASE BLOCKED" : run.verdict;
  console.log("");
  console.log(paint(`=== ${verdictLabel} ===`, run.verdict));
  console.log(`Scenario: ${run.scenario}  (severity: ${run.severity})`);
  console.log(`Payment: ${maskId(run.payment_id)}`);
  for (const r of run.invariant_results) {
    const mark = r.status === "PASS" ? paint("PASS", "PASS") : paint("FAIL", "BLOCKED");
    console.log(`  [${mark}] ${r.name} — ${r.expected}`);
  }
  if (run.verdict === "BLOCKED" || run.verdict === "FAIL") {
    console.log("");
    console.log(`Likely cause:    ${run.likely_cause}`);
    console.log(`Business impact: ${run.business_impact}`);
    console.log(`Suggested fix:   ${run.suggested_fix}`);
  }
}

const program = new Command();
program
  .name("paychaos")
  .description(
    "PayChaos — payment chaos-engineering and financial-correctness testing (SAFE MODE, no real money used)"
  )
  .version("0.1.0");

program
  .command("list")
  .description("List available scenarios")
  .action(() => {
    const files = readdirSync(SCENARIOS_DIR).filter((f) => f.endsWith(".yaml"));
    console.log("Available scenarios:\n");
    for (const f of files) {
      const scenario = loadScenario(path.join(SCENARIOS_DIR, f));
      console.log(`  ${scenario.name.padEnd(22)} [${scenario.severity}]  ${scenario.description?.trim().split("\n")[0] ?? ""}`);
    }
  });

program
  .command("run")
  .description("Run a single chaos scenario against the sample merchant app")
  .requiredOption("--scenario <name>", "scenario name (see `paychaos list`)")
  .option("--idempotent", "run the merchant app with the idempotency fix enabled", false)
  .option("--simulate-db-failure", "inject one simulated DB failure per event (use case D)", false)
  .action(async (opts) => {
    const scenarioPath = path.join(SCENARIOS_DIR, `${opts.scenario}.yaml`);
    const scenario = loadScenario(scenarioPath);

    console.log("SAFE MODE — No real money will be used.");
    console.log(`Merchant mode: ${opts.idempotent ? "idempotent (fixed)" : "default (as-is)"}`);

    const { server, baseUrl } = await startMerchant(!!opts.idempotent, !!opts.simulateDbFailure);
    try {
      const run = await runScenario(scenario, {
        merchantBaseUrl: baseUrl,
        onLog: (line) => console.log(`  ${line}`),
      });
      const { mdPath, htmlPath } = writeReports(run);
      const db = openDb(DB_PATH);
      const runId = saveRun(db, run, { idempotent: !!opts.idempotent });
      printSummary(run);
      console.log("");
      console.log(`Report written to:\n  ${mdPath}\n  ${htmlPath}`);
      console.log(`Saved to release history as ${runId} (see: paychaos history)`);
      process.exitCode = run.verdict === "PASS" ? 0 : 1;
    } finally {
      server.close();
    }
  });

program
  .command("demo")
  .description("Run the full hackathon demo path: happy path -> duplicate webhook (BLOCK) -> fix -> rerun (PASS)")
  .action(async () => {
    console.log("SAFE MODE — No real money will be used.\n");

    console.log(paint("Step 1/3 — happy path (baseline)", "PASS"));
    {
      const { server, baseUrl } = await startMerchant(false, false);
      const scenario = loadScenario(path.join(SCENARIOS_DIR, "happy-path.yaml"));
      const run = await runScenario(scenario, { merchantBaseUrl: baseUrl });
      writeReports(run);
      saveRun(openDb(DB_PATH), run, { idempotent: false });
      printSummary(run);
      server.close();
    }

    console.log("\n" + paint("Step 2/3 — duplicate webhook against the buggy merchant app", "BLOCKED"));
    {
      const { server, baseUrl } = await startMerchant(false, false);
      const scenario = loadScenario(path.join(SCENARIOS_DIR, "duplicate-webhook.yaml"));
      const run = await runScenario(scenario, { merchantBaseUrl: baseUrl });
      writeReports(run);
      saveRun(openDb(DB_PATH), run, { idempotent: false });
      printSummary(run);
      server.close();
    }

    console.log("\n" + paint("Step 3/3 — same scenario, idempotency fix enabled", "PASS"));
    {
      const { server, baseUrl } = await startMerchant(true, false);
      const scenario = loadScenario(path.join(SCENARIOS_DIR, "duplicate-webhook.yaml"));
      const run = await runScenario(scenario, { merchantBaseUrl: baseUrl });
      writeReports(run);
      saveRun(openDb(DB_PATH), run, { idempotent: true });
      printSummary(run);
      server.close();
      process.exitCode = run.verdict === "PASS" ? 0 : 1;
    }

    console.log(`\nReports written to: ${REPORTS_DIR}`);
  });

const project = program.command("project").description("Manage registered staging projects (FR-1)");

project
  .command("add")
  .description("Register a staging application")
  .requiredOption("--name <name>", "project name")
  .requiredOption("--base-url <url>", "staging application base URL")
  .requiredOption("--webhook-url <url>", "staging application webhook URL")
  .option("--domain-type <type>", "domain type", "ticketing")
  .option("--mode <mode>", "synthetic | razorpay-test", "synthetic")
  .option("--razorpay-key-id <keyId>", "Razorpay key id (must be rzp_test_...)")
  .action((opts) => {
    if (opts.razorpayKeyId) {
      try {
        assertTestModeKey(opts.razorpayKeyId);
      } catch (e) {
        console.error(paint((e as Error).message, "BLOCKED"));
        process.exitCode = 1;
        return;
      }
    }
    const db = openDb(DB_PATH);
    const rec = createProject(db, {
      name: opts.name,
      domain_type: opts.domainType,
      base_url: opts.baseUrl,
      webhook_url: opts.webhookUrl,
      mode: opts.mode === "razorpay-test" ? "razorpay-test" : "synthetic",
      razorpay_key_id: opts.razorpayKeyId ?? null,
    });
    console.log(`Registered project ${rec.id} — ${rec.name}`);
  });

project
  .command("list")
  .description("List registered projects")
  .action(() => {
    const db = openDb(DB_PATH);
    const rows = listProjects(db);
    if (!rows.length) {
      console.log("No projects registered. Use `paychaos project add ...`.");
      return;
    }
    for (const p of rows) {
      console.log(`${p.id}  ${p.name.padEnd(32)} ${p.mode.padEnd(14)} ${p.base_url}`);
    }
  });

program
  .command("history")
  .description("Show release history (persisted run results)")
  .option("--limit <n>", "max rows", "20")
  .action((opts) => {
    const db = openDb(DB_PATH);
    const rows = listRuns(db, Number(opts.limit));
    const totals = releaseSummary(db);
    console.log(
      `Totals — PASS: ${totals.PASS ?? 0}  BLOCKED: ${totals.BLOCKED ?? 0}  FAIL: ${totals.FAIL ?? 0}  INCONCLUSIVE: ${totals.INCONCLUSIVE ?? 0}\n`
    );
    if (!rows.length) {
      console.log("No runs recorded yet.");
      return;
    }
    for (const r of rows) {
      const status = paint(r.status.padEnd(12), r.status === "BLOCKED" || r.status === "FAIL" ? "BLOCKED" : r.status);
      console.log(`${r.id}  ${status} ${r.scenario_name.padEnd(20)} ${maskId(r.payment_id).padEnd(16)} ${r.started_at}`);
    }
  });

program
  .command("dashboard")
  .description("Start the local PayChaos web dashboard (Screens 1-5)")
  .option("--port <port>", "port to listen on", "4100")
  .action(async (opts) => {
    const { url } = await startDashboard({ port: Number(opts.port) });
    console.log("SAFE MODE — No real money will be used.");
    console.log(`PayChaos dashboard running at ${url}`);
    console.log("Press Ctrl+C to stop.");
  });

const audit = program.command("audit").description("Inspect the tamper-evident release-history hash chain");

audit
  .command("verify")
  .description("Recompute the audit chain from genesis and check it against stored hashes")
  .action(() => {
    const db = openDb(DB_PATH);
    const result = verifyAuditTrail(db);
    if (result.valid) {
      console.log(paint(`✓ Audit chain intact — ${result.total_rows} row(s) verified.`, "PASS"));
    } else {
      console.log(paint(`✗ Audit chain BROKEN at ${result.broken_at_id} (seq ${result.broken_at_seq})`, "BLOCKED"));
      console.log(result.detail);
      process.exitCode = 1;
    }
  });

program
  .command("fuzz")
  .description("Run a chaos matrix (duplicate/delay/drop/db-failure) against a scenario's event type")
  .requiredOption("--scenario <name>", "base scenario to fuzz (its event type + assertions are reused)")
  .option("--idempotent", "run against the idempotency-fixed merchant app", false)
  .action(async (opts) => {
    const scenarioPath = path.join(SCENARIOS_DIR, `${opts.scenario}.yaml`);
    const scenario = loadScenario(scenarioPath);
    console.log("SAFE MODE — No real money will be used.");
    console.log(`Fuzzing "${scenario.name}" — ${buildFuzzMatrix().length} variations, merchant mode: ${opts.idempotent ? "idempotent (fixed)" : "default (as-is)"}\n`);

    const { server, baseUrl } = await startMerchant(!!opts.idempotent, false);
    try {
      const started_at = new Date().toISOString();
      const output = await runFuzz(scenario, baseUrl, (line) => console.log(`  ${line}`));
      const completed_at = new Date().toISOString();

      console.log("\n" + paint("=== FUZZ RESULTS ===", "PASS"));
      let failed = 0;
      for (const v of output.variations) {
        const ok = v.verdict === "PASS";
        if (!ok) failed++;
        const marker = ok ? paint("PASS   ", "PASS") : paint(v.verdict.padEnd(7), "BLOCKED");
        console.log(`  [${marker}] ${v.label}`);
      }
      console.log(`\n${output.variations.length - failed}/${output.variations.length} variations passed.`);

      const db = openDb(DB_PATH);
      const fuzzId = saveFuzzRun(
        db,
        { base_scenario: scenario.name, idempotent: !!opts.idempotent, variations: output.variations },
        started_at,
        completed_at
      );
      console.log(`Saved fuzz run as ${fuzzId} (see: paychaos fuzz-history)`);
      process.exitCode = failed > 0 && !opts.idempotent ? 0 : 0; // fuzzing is diagnostic, not a release gate by default
    } finally {
      server.close();
    }
  });

program
  .command("fuzz-history")
  .description("Show past fuzz runs")
  .option("--limit <n>", "max rows", "10")
  .action((opts) => {
    const db = openDb(DB_PATH);
    const rows = listFuzzRuns(db, Number(opts.limit));
    if (!rows.length) {
      console.log("No fuzz runs recorded yet. Try `paychaos fuzz --scenario duplicate-webhook`.");
      return;
    }
    for (const r of rows) {
      const ratio = `${r.total_variations - r.failed_variations}/${r.total_variations} passed`;
      console.log(`${r.id}  ${r.base_scenario.padEnd(24)} ${ratio.padEnd(16)} ${r.started_at}`);
    }
  });

program
  .command("generate")
  .description("Generate a scenario YAML from a plain-English description (AI if ANTHROPIC_API_KEY is set, heuristic otherwise)")
  .requiredOption("--describe <text>", "plain-English description of the chaos to test")
  .option("--save <name>", "save to scenarios/<name>.yaml instead of printing")
  .option("--run", "immediately run the generated scenario", false)
  .action(async (opts) => {
    const result = await generateScenarioFromText(opts.describe);
    const providerLabel = activeProvider() === "gemini" ? "Gemini (GEMINI_API_KEY detected)" : "Claude (ANTHROPIC_API_KEY detected)";
    console.log(`Generated via: ${result.source === "ai" ? providerLabel : "heuristic fallback (no GEMINI_API_KEY or ANTHROPIC_API_KEY set)"}`);
    for (const note of result.notes) console.log(`  - ${note}`);
    console.log("");

    const yamlText = yamlDump(result.scenario, { lineWidth: 100 });
    console.log(yamlText);

    if (opts.save) {
      const dest = path.join(SCENARIOS_DIR, `${opts.save}.yaml`);
      fsWriteFileSync(dest, yamlText, "utf-8");
      console.log(`Saved to ${dest}`);
    }

    if (opts.run) {
      const { server, baseUrl } = await startMerchant(false, false);
      try {
        const run = await runScenario(result.scenario, {
          merchantBaseUrl: baseUrl,
          onLog: (line) => console.log(`  ${line}`),
        });
        const db = openDb(DB_PATH);
        saveRun(db, run, { idempotent: false });
        printSummary(run);
        process.exitCode = run.verdict === "PASS" ? 0 : 1;
      } finally {
        server.close();
      }
    }
  });

program.parseAsync(process.argv);
