// Dashboard server.
//
// A single long-lived Express process that combines:
//  - the static single-page dashboard (public/)
//  - a REST API for projects, scenarios, and run history (§12 data model)
//  - one long-lived embedded sample merchant app, reset between runs
//  - SSE live log streaming for the "Test runner" screen
//
// Run with: node dist/dashboard/server.js  (or `paychaos dashboard`)

import express, { type Request, type Response } from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";

import { createMerchantApp } from "../merchant/merchant-app.js";
import { loadScenario } from "../engine/scenario-loader.js";
import { runScenario } from "../engine/runner.js";
import { toMarkdown, toHtml, maskId } from "../engine/report.js";
import {
  openDb,
  createProject,
  listProjects,
  saveRun,
  listRuns,
  getRun,
  releaseSummary,
  getProject,
  verifyAuditTrail,
  saveFuzzRun,
  listFuzzRuns,
  getFuzzRun,
} from "../db.js";
import { getRunEmitter, publish, cleanup, replay, isFinished } from "./run-bus.js";
import { runFuzz, buildFuzzMatrix } from "../engine/fuzzer.js";
import { generateScenarioFromText } from "../engine/ai-scenario-generator.js";
import { hasApiKey, activeProvider } from "../ai/client.js";
import { writeFileSync } from "node:fs";
import { dump as yamlDump } from "js-yaml";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");
const SCENARIOS_DIR = path.join(REPO_ROOT, "scenarios");
const PUBLIC_DIR = path.join(REPO_ROOT, "public");
const DB_PATH = path.join(REPO_ROOT, "data", "paychaos.sqlite");

export interface DashboardOptions {
  port?: number;
}

export async function startDashboard(opts: DashboardOptions = {}): Promise<{
  server: Server;
  url: string;
}> {
  const db = openDb(DB_PATH);

  // One long-lived embedded merchant app for the whole dashboard
  // session — idempotency and DB-failure simulation are toggled at
  // runtime via /__config so "flip the fix and rerun" works without
  // restarting anything (Screen 3/4 workflow).
  const { app: merchantApp, store: merchantStore } = createMerchantApp({
    idempotent: false,
    simulateDbFailureOnce: false,
    quiet: true,
  });
  const merchantServer = await new Promise<Server>((resolve) => {
    const s = merchantApp.listen(0, () => resolve(s));
  });
  const merchantAddr = merchantServer.address();
  const merchantPort = typeof merchantAddr === "object" && merchantAddr ? merchantAddr.port : 0;
  const merchantBaseUrl = `http://127.0.0.1:${merchantPort}`;

  // Auto-register the bundled sample app as the default project if the
  // projects table is empty, so Screen 1/2/3 have something to show on
  // first run without requiring manual setup.
  if (listProjects(db).length === 0) {
    createProject(db, {
      name: "Sample Ticketing App (bundled, embedded)",
      domain_type: "ticketing",
      base_url: merchantBaseUrl,
      webhook_url: `${merchantBaseUrl}/webhook`,
      mode: "synthetic",
      razorpay_key_id: null,
    });
  }

  const app = express();
  app.use(express.json());
  app.use(express.static(PUBLIC_DIR));

  // --- Screen 1: Projects -------------------------------------------
  app.get("/api/projects", (_req: Request, res: Response) => {
    res.json(listProjects(db));
  });

  app.post("/api/projects", (req: Request, res: Response) => {
    const { name, domain_type, base_url, webhook_url, mode, razorpay_key_id } = req.body ?? {};
    if (!name || !base_url || !webhook_url) {
      return res.status(400).json({ error: "name, base_url and webhook_url are required" });
    }
    if (razorpay_key_id && String(razorpay_key_id).startsWith("rzp_live_")) {
      // FR-2 / §15.1 — reject production keys outright, even at
      // registration time, before any scenario can run against them.
      return res.status(400).json({
        error: "Production Razorpay keys (rzp_live_...) are rejected. Use a rzp_test_ key or synthetic mode.",
      });
    }
    const project = createProject(db, {
      name,
      domain_type: domain_type || "ticketing",
      base_url,
      webhook_url,
      mode: mode === "razorpay-test" ? "razorpay-test" : "synthetic",
      razorpay_key_id: razorpay_key_id || null,
    });
    res.status(201).json(project);
  });

  app.post("/api/projects/:id/check", async (req: Request, res: Response) => {
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: "not found" });
    const start = Date.now();
    try {
      const target = `${project.base_url.replace(/\/$/, "")}/__health`;
      const r = await fetch(target).catch(() => fetch(project.base_url));
      res.json({ ok: r.ok, status: r.status, latency_ms: Date.now() - start });
    } catch (e) {
      res.json({ ok: false, error: e instanceof Error ? e.message : String(e), latency_ms: Date.now() - start });
    }
  });

  // --- Screen 2: Scenario library -------------------------------------
  app.get("/api/scenarios", (_req: Request, res: Response) => {
    const files = readdirSync(SCENARIOS_DIR).filter((f) => f.endsWith(".yaml"));
    const scenarios = files.map((f) => loadScenario(path.join(SCENARIOS_DIR, f)));
    res.json(scenarios);
  });

  // --- Merchant runtime config (idempotency toggle) --------------------
  app.get("/api/merchant/config", (_req: Request, res: Response) => {
    res.json({
      idempotent: merchantStore.idempotent,
      simulateDbFailureAlways: merchantStore.simulateDbFailureAlways,
      base_url: merchantBaseUrl,
    });
  });

  app.post("/api/merchant/config", (req: Request, res: Response) => {
    if (typeof req.body?.idempotent === "boolean") merchantStore.idempotent = req.body.idempotent;
    if (typeof req.body?.simulateDbFailureAlways === "boolean")
      merchantStore.simulateDbFailureAlways = req.body.simulateDbFailureAlways;
    res.json({
      idempotent: merchantStore.idempotent,
      simulateDbFailureAlways: merchantStore.simulateDbFailureAlways,
    });
  });

  // --- Screen 3/4: Trigger a run, then stream + fetch its result -----
  app.post("/api/run", (req: Request, res: Response) => {
    const { scenario: scenarioName, project_id, release_version } = req.body ?? {};
    if (!scenarioName) return res.status(400).json({ error: "scenario is required" });

    let scenario;
    try {
      scenario = loadScenario(path.join(SCENARIOS_DIR, `${scenarioName}.yaml`));
    } catch (e) {
      return res.status(404).json({ error: `unknown scenario "${scenarioName}"` });
    }

    const runId = `pending_${randomUUID().slice(0, 10)}`;
    res.status(202).json({ run_id: runId, stream_url: `/api/runs/${runId}/stream` });

    const project = project_id ? getProject(db, project_id) : undefined;
    const targetBaseUrl = project?.base_url ?? merchantBaseUrl;

    // Fire and stream asynchronously — the HTTP response above already
    // returned so the client can open the SSE connection immediately.
    (async () => {
      try {
        const run = await runScenario(scenario, {
          merchantBaseUrl: targetBaseUrl,
          onLog: (line) => publish(runId, { type: "log", line }),
        });
        const savedId = saveRun(db, run, {
          project_id: project?.id,
          release_version,
          idempotent: merchantStore.idempotent,
        });
        publish(runId, { type: "done", result: { ...run, saved_run_id: savedId } });
      } catch (e) {
        publish(runId, { type: "error", message: e instanceof Error ? e.message : String(e) });
      } finally {
        cleanup(runId);
      }
    })();
  });

  app.get("/api/runs/:id/stream", (req: Request, res: Response) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    const runId = req.params.id;
    // Replay anything that already happened before this client
    // connected (handles the race where a fast scenario finishes
    // before the browser's EventSource handshake completes).
    for (const event of replay(runId)) {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    if (isFinished(runId)) {
      res.end();
      return;
    }

    const emitter = getRunEmitter(runId);
    const handler = (event: unknown) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    emitter.on("event", handler);
    req.on("close", () => emitter.off("event", handler));
  });

  // --- Screen 5: Release history ---------------------------------------
  app.get("/api/runs", (req: Request, res: Response) => {
    const limit = Number(req.query.limit ?? 50);
    res.json({ runs: listRuns(db, limit), totals: releaseSummary(db) });
  });

  app.get("/api/runs/:id", (req: Request, res: Response) => {
    const run = getRun(db, req.params.id);
    if (!run) return res.status(404).json({ error: "not found" });
    res.json(run);
  });

  app.get("/api/runs/:id/report.md", (req: Request, res: Response) => {
    const run = getRun(db, req.params.id);
    if (!run) return res.status(404).send("not found");
    res.type("text/markdown").send(toMarkdown(run));
  });

  app.get("/api/runs/:id/report.html", (req: Request, res: Response) => {
    const run = getRun(db, req.params.id);
    if (!run) return res.status(404).send("not found");
    res.type("html").send(toHtml(run));
  });

  // --- Audit trail (tamper-evident history) -----------------------------
  app.get("/api/audit/verify", (_req: Request, res: Response) => {
    res.json(verifyAuditTrail(db));
  });

  // --- AI status ----------------------------------------------------------
  app.get("/api/ai/status", (_req: Request, res: Response) => {
    res.json({ configured: hasApiKey(), provider: activeProvider() });
  });

  // --- AI scenario generator ---------------------------------------------
  app.post("/api/generate", async (req: Request, res: Response) => {
    const description = req.body?.description as string | undefined;
    if (!description || !description.trim()) {
      return res.status(400).json({ error: "description is required" });
    }
    try {
      const result = await generateScenarioFromText(description);
      res.json(result);
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post("/api/generate/save", (req: Request, res: Response) => {
    const { name, scenario } = req.body ?? {};
    if (!name || !scenario) return res.status(400).json({ error: "name and scenario are required" });
    try {
      const dest = path.join(SCENARIOS_DIR, `${name}.yaml`);
      writeFileSync(dest, yamlDump(scenario, { lineWidth: 100 }), "utf-8");
      res.status(201).json({ saved: dest });
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // --- Chaos fuzzer ---------------------------------------------------
  app.get("/api/fuzz/matrix", (_req: Request, res: Response) => {
    res.json(buildFuzzMatrix());
  });

  app.post("/api/fuzz", (req: Request, res: Response) => {
    const { scenario: scenarioName } = req.body ?? {};
    if (!scenarioName) return res.status(400).json({ error: "scenario is required" });

    let scenario;
    try {
      scenario = loadScenario(path.join(SCENARIOS_DIR, `${scenarioName}.yaml`));
    } catch (e) {
      return res.status(404).json({ error: `unknown scenario "${scenarioName}"` });
    }

    const fuzzId = `pending_${randomUUID().slice(0, 10)}`;
    res.status(202).json({ fuzz_id: fuzzId, stream_url: `/api/fuzz/${fuzzId}/stream` });

    (async () => {
      const started_at = new Date().toISOString();
      try {
        const output = await runFuzz(scenario, merchantBaseUrl, (line) => publish(fuzzId, { type: "log", line }));
        const completed_at = new Date().toISOString();
        const savedId = saveFuzzRun(
          db,
          { base_scenario: scenario.name, idempotent: merchantStore.idempotent, variations: output.variations },
          started_at,
          completed_at
        );
        publish(fuzzId, { type: "done", result: { ...output, saved_fuzz_id: savedId } });
      } catch (e) {
        publish(fuzzId, { type: "error", message: e instanceof Error ? e.message : String(e) });
      } finally {
        cleanup(fuzzId);
      }
    })();
  });

  app.get("/api/fuzz/:id/stream", (req: Request, res: Response) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const fuzzId = req.params.id;
    for (const event of replay(fuzzId)) {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    if (isFinished(fuzzId)) {
      res.end();
      return;
    }
    const emitter = getRunEmitter(fuzzId);
    const handler = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    emitter.on("event", handler);
    req.on("close", () => emitter.off("event", handler));
  });

  app.get("/api/fuzz-runs", (req: Request, res: Response) => {
    res.json(listFuzzRuns(db, Number(req.query.limit ?? 20)));
  });

  app.get("/api/fuzz-runs/:id", (req: Request, res: Response) => {
    const run = getFuzzRun(db, req.params.id);
    if (!run) return res.status(404).json({ error: "not found" });
    res.json(run);
  });

  const port = opts.port ?? 4100;
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(port, () => resolve(s));
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;

  return { server, url: `http://127.0.0.1:${actualPort}` };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 4100);
  startDashboard({ port }).then(({ url }) => {
    console.log(`SAFE MODE — No real money will be used.`);
    console.log(`[dashboard] PayChaos dashboard listening on ${url}`);
  });
}
