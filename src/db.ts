// Local persistence layer.
//
// PRD §11 recommends Supabase/Postgres; for a locally-run developer
// tool a zero-install embedded database is the right tradeoff, so this
// uses Node's built-in `node:sqlite` (stable enough for this use case,
// no native module compilation required). The schema mirrors §12's
// data model (projects / scenarios / test_runs / events / observations
// / invariant_results) as closely as SQLite allows.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import type { ScenarioRunResult } from "./types.js";

export interface ProjectRecord {
  id: string;
  name: string;
  domain_type: string;
  base_url: string;
  webhook_url: string;
  mode: "synthetic" | "razorpay-test";
  razorpay_key_id?: string | null;
  created_at: string;
}

let db: DatabaseSync | null = null;

export function openDb(dbPath: string): DatabaseSync {
  if (db) return db;
  mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new DatabaseSync(dbPath);
  migrate(db);
  return db;
}

function migrate(database: DatabaseSync) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      domain_type TEXT NOT NULL,
      base_url TEXT NOT NULL,
      webhook_url TEXT NOT NULL,
      mode TEXT NOT NULL,
      razorpay_key_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS test_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      scenario_name TEXT NOT NULL,
      severity TEXT NOT NULL,
      status TEXT NOT NULL,
      payment_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      release_version TEXT,
      summary TEXT,
      idempotent_mode INTEGER NOT NULL DEFAULT 0,
      raw_result TEXT NOT NULL,
      seq INTEGER NOT NULL,
      prev_hash TEXT NOT NULL,
      row_hash TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fuzz_runs (
      id TEXT PRIMARY KEY,
      base_scenario TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      idempotent_mode INTEGER NOT NULL DEFAULT 0,
      total_variations INTEGER NOT NULL,
      failed_variations INTEGER NOT NULL,
      summary_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      delivery_number INTEGER NOT NULL,
      delivered_at TEXT NOT NULL,
      http_status INTEGER,
      latency_ms INTEGER NOT NULL,
      dropped INTEGER NOT NULL,
      FOREIGN KEY(run_id) REFERENCES test_runs(id)
    );

    CREATE TABLE IF NOT EXISTS observations (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      source TEXT NOT NULL,
      state_json TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      FOREIGN KEY(run_id) REFERENCES test_runs(id)
    );

    CREATE TABLE IF NOT EXISTS invariant_results (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      name TEXT NOT NULL,
      severity TEXT NOT NULL,
      expected_value TEXT NOT NULL,
      actual_value TEXT NOT NULL,
      status TEXT NOT NULL,
      explanation TEXT NOT NULL,
      FOREIGN KEY(run_id) REFERENCES test_runs(id)
    );
  `);
}

// --- Tamper-evident audit chain -----------------------------------------
//
// Every test_runs row commits to the row before it, git-commit style:
// row_hash = sha256(prev_hash + canonical(row fields)). This doesn't
// prevent someone with direct DB access from editing a row — nothing
// local-only can — but it makes such edits *detectable*: recomputing
// the chain from genesis will disagree with the stored hash at exactly
// the tampered row, which `verifyAuditTrail` reports. That's the
// concrete, checkable claim: "provably untampered", not just "logged".

const GENESIS_HASH = "GENESIS";

function canonicalRowPayload(fields: Record<string, unknown>): string {
  // Stable key order so the hash doesn't depend on object property
  // insertion order.
  const sortedKeys = Object.keys(fields).sort();
  return JSON.stringify(sortedKeys.map((k) => [k, fields[k]]));
}

function computeRowHash(prevHash: string, fields: Record<string, unknown>): string {
  return createHash("sha256").update(prevHash + canonicalRowPayload(fields)).digest("hex");
}

function getChainTip(database: DatabaseSync): { seq: number; hash: string } {
  const row = database
    .prepare(`SELECT seq, row_hash FROM test_runs ORDER BY seq DESC LIMIT 1`)
    .get() as { seq: number; row_hash: string } | undefined;
  return row ? { seq: row.seq, hash: row.row_hash } : { seq: 0, hash: GENESIS_HASH };
}

export interface AuditVerification {
  valid: boolean;
  total_rows: number;
  broken_at_id: string | null;
  broken_at_seq: number | null;
  detail: string;
}

/** Recomputes the hash chain from genesis and checks it against what's stored. */
export function verifyAuditTrail(database: DatabaseSync): AuditVerification {
  const rows = database
    .prepare(
      `SELECT id, project_id, scenario_name, severity, status, payment_id, order_id,
              started_at, completed_at, release_version, summary, idempotent_mode,
              raw_result, seq, prev_hash, row_hash
       FROM test_runs ORDER BY seq ASC`
    )
    .all() as any[];

  let expectedPrev = GENESIS_HASH;
  for (const row of rows) {
    const fields = {
      id: row.id,
      project_id: row.project_id,
      scenario_name: row.scenario_name,
      severity: row.severity,
      status: row.status,
      payment_id: row.payment_id,
      order_id: row.order_id,
      started_at: row.started_at,
      completed_at: row.completed_at,
      release_version: row.release_version,
      summary: row.summary,
      idempotent_mode: row.idempotent_mode,
      raw_result: row.raw_result,
    };
    if (row.prev_hash !== expectedPrev) {
      return {
        valid: false,
        total_rows: rows.length,
        broken_at_id: row.id,
        broken_at_seq: row.seq,
        detail: `Row ${row.id} (seq ${row.seq}) expected prev_hash ${expectedPrev.slice(0, 12)}... but stored prev_hash is ${String(row.prev_hash).slice(0, 12)}...`,
      };
    }
    const recomputed = computeRowHash(expectedPrev, fields);
    if (recomputed !== row.row_hash) {
      return {
        valid: false,
        total_rows: rows.length,
        broken_at_id: row.id,
        broken_at_seq: row.seq,
        detail: `Row ${row.id} (seq ${row.seq}) content does not match its committed hash — this row was modified after being written.`,
      };
    }
    expectedPrev = row.row_hash;
  }

  return {
    valid: true,
    total_rows: rows.length,
    broken_at_id: null,
    broken_at_seq: null,
    detail: `Chain intact across ${rows.length} row(s).`,
  };
}

/**
 * Demo-only utility: directly corrupts a row's summary WITHOUT updating
 * its hash, to demonstrate that verifyAuditTrail() catches it. Never
 * called from normal application flow.
 */
export function _tamperDemo(database: DatabaseSync, runId: string): boolean {
  const result = database
    .prepare(`UPDATE test_runs SET summary = ? WHERE id = ?`)
    .run(`[TAMPERED at ${new Date().toISOString()}]`, runId);
  return result.changes > 0;
}

// --- Projects ---------------------------------------------------------

export function createProject(
  database: DatabaseSync,
  input: Omit<ProjectRecord, "id" | "created_at">
): ProjectRecord {
  const rec: ProjectRecord = {
    id: `proj_${randomUUID().slice(0, 8)}`,
    created_at: new Date().toISOString(),
    ...input,
  };
  database
    .prepare(
      `INSERT INTO projects (id, name, domain_type, base_url, webhook_url, mode, razorpay_key_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      rec.id,
      rec.name,
      rec.domain_type,
      rec.base_url,
      rec.webhook_url,
      rec.mode,
      rec.razorpay_key_id ?? null,
      rec.created_at
    );
  return rec;
}

export function listProjects(database: DatabaseSync): ProjectRecord[] {
  return database.prepare(`SELECT * FROM projects ORDER BY created_at DESC`).all() as unknown as ProjectRecord[];
}

export function getProject(database: DatabaseSync, id: string): ProjectRecord | undefined {
  return database.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as
    | ProjectRecord
    | undefined;
}

// --- Test runs ----------------------------------------------------------

export function saveRun(
  database: DatabaseSync,
  run: ScenarioRunResult,
  opts: { project_id?: string; release_version?: string; idempotent: boolean }
): string {
  const runId = `run_${randomUUID().slice(0, 10)}`;
  const summary =
    run.verdict === "PASS"
      ? `${run.scenario}: all invariants held`
      : `${run.scenario}: ${run.invariant_results.filter((r) => r.status === "FAIL").length} invariant(s) failed`;

  const tip = getChainTip(database);
  const fields = {
    id: runId,
    project_id: opts.project_id ?? null,
    scenario_name: run.scenario,
    severity: run.severity,
    status: run.verdict,
    payment_id: run.payment_id,
    order_id: run.order_id,
    started_at: run.started_at,
    completed_at: run.completed_at,
    release_version: opts.release_version ?? null,
    summary,
    idempotent_mode: opts.idempotent ? 1 : 0,
    raw_result: JSON.stringify(run),
  };
  const rowHash = computeRowHash(tip.hash, fields);

  database
    .prepare(
      `INSERT INTO test_runs
        (id, project_id, scenario_name, severity, status, payment_id, order_id,
         started_at, completed_at, release_version, summary, idempotent_mode, raw_result,
         seq, prev_hash, row_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      fields.id,
      fields.project_id,
      fields.scenario_name,
      fields.severity,
      fields.status,
      fields.payment_id,
      fields.order_id,
      fields.started_at,
      fields.completed_at,
      fields.release_version,
      fields.summary,
      fields.idempotent_mode,
      fields.raw_result,
      tip.seq + 1,
      tip.hash,
      rowHash
    );

  const insertEvent = database.prepare(
    `INSERT INTO events (id, run_id, event_type, delivery_number, delivered_at, http_status, latency_ms, dropped)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const d of run.deliveries) {
    insertEvent.run(
      `evt_${randomUUID().slice(0, 10)}`,
      runId,
      d.event_type,
      d.delivery_number,
      d.delivered_at,
      d.http_status,
      d.latency_ms,
      d.dropped ? 1 : 0
    );
  }

  const insertObs = database.prepare(
    `INSERT INTO observations (id, run_id, source, state_json, observed_at) VALUES (?, ?, ?, ?, ?)`
  );
  for (const o of run.observations) {
    insertObs.run(`obs_${randomUUID().slice(0, 10)}`, runId, o.source, JSON.stringify(o), o.observed_at);
  }

  const insertInv = database.prepare(
    `INSERT INTO invariant_results (id, run_id, name, severity, expected_value, actual_value, status, explanation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const r of run.invariant_results) {
    insertInv.run(
      `inv_${randomUUID().slice(0, 10)}`,
      runId,
      r.name,
      r.severity,
      r.expected,
      r.actual,
      r.status,
      r.explanation
    );
  }

  return runId;
}

export interface RunHistoryRow {
  id: string;
  scenario_name: string;
  severity: string;
  status: string;
  payment_id: string;
  started_at: string;
  completed_at: string;
  release_version: string | null;
  summary: string;
  idempotent_mode: number;
}

export function listRuns(database: DatabaseSync, limit = 50): RunHistoryRow[] {
  return database
    .prepare(
      `SELECT id, scenario_name, severity, status, payment_id, started_at, completed_at, release_version, summary, idempotent_mode
       FROM test_runs ORDER BY started_at DESC LIMIT ?`
    )
    .all(limit) as unknown as RunHistoryRow[];
}

export function getRun(database: DatabaseSync, id: string): ScenarioRunResult | undefined {
  const row = database.prepare(`SELECT raw_result FROM test_runs WHERE id = ?`).get(id) as
    | { raw_result: string }
    | undefined;
  return row ? (JSON.parse(row.raw_result) as ScenarioRunResult) : undefined;
}

export function releaseSummary(database: DatabaseSync) {
  const rows = database
    .prepare(
      `SELECT status, COUNT(*) as count FROM test_runs GROUP BY status`
    )
    .all() as { status: string; count: number }[];
  const totals: Record<string, number> = { PASS: 0, FAIL: 0, BLOCKED: 0, INCONCLUSIVE: 0 };
  for (const r of rows) totals[r.status] = r.count;
  return totals;
}

// --- Fuzz runs -----------------------------------------------------------

export interface FuzzVariationResult {
  label: string;
  overrides: Record<string, unknown>;
  verdict: string;
  failed_invariants: string[];
}

export interface FuzzRunSummary {
  base_scenario: string;
  idempotent: boolean;
  variations: FuzzVariationResult[];
}

export function saveFuzzRun(
  database: DatabaseSync,
  summary: FuzzRunSummary,
  started_at: string,
  completed_at: string
): string {
  const id = `fuzz_${randomUUID().slice(0, 10)}`;
  const failedCount = summary.variations.filter((v) => v.verdict !== "PASS").length;
  database
    .prepare(
      `INSERT INTO fuzz_runs (id, base_scenario, started_at, completed_at, idempotent_mode, total_variations, failed_variations, summary_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      summary.base_scenario,
      started_at,
      completed_at,
      summary.idempotent ? 1 : 0,
      summary.variations.length,
      failedCount,
      JSON.stringify(summary)
    );
  return id;
}

export interface FuzzRunRow {
  id: string;
  base_scenario: string;
  started_at: string;
  completed_at: string;
  idempotent_mode: number;
  total_variations: number;
  failed_variations: number;
}

export function listFuzzRuns(database: DatabaseSync, limit = 20): FuzzRunRow[] {
  return database
    .prepare(
      `SELECT id, base_scenario, started_at, completed_at, idempotent_mode, total_variations, failed_variations
       FROM fuzz_runs ORDER BY started_at DESC LIMIT ?`
    )
    .all(limit) as unknown as FuzzRunRow[];
}

export function getFuzzRun(database: DatabaseSync, id: string): FuzzRunSummary | undefined {
  const row = database.prepare(`SELECT summary_json FROM fuzz_runs WHERE id = ?`).get(id) as
    | { summary_json: string }
    | undefined;
  return row ? (JSON.parse(row.summary_json) as FuzzRunSummary) : undefined;
}
