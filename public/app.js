// PayChaos dashboard — vanilla JS SPA. No build step, no framework:
// this is a local developer tool, so plain fetch + template strings
// keep it inspectable and dependency-free.

const screenEl = document.getElementById("screen");
const tabsEl = document.getElementById("tabs");

const state = {
  projects: [],
  scenarios: [],
  merchantConfig: { idempotent: false, simulateDbFailureAlways: false },
  pendingScenario: null,
  lastRun: null,
  history: { runs: [], totals: {} },
};

// ---------- tiny router ----------

const routes = ["setup", "scenarios", "runner", "fuzz", "report", "history"];

function currentRoute() {
  const hash = location.hash.replace(/^#\/?/, "");
  const [name, query] = hash.split("?");
  const params = Object.fromEntries(new URLSearchParams(query));
  return { name: routes.includes(name) ? name : "scenarios", params };
}

async function render() {
  const { name, params } = currentRoute();
  [...tabsEl.children].forEach((btn) => btn.classList.toggle("active", btn.dataset.route === name));
  const renderers = { setup: renderSetup, scenarios: renderScenarios, runner: renderRunner, fuzz: renderFuzz, report: renderReport, history: renderHistory };
  await renderers[name](params);
}

tabsEl.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-route]");
  if (btn) location.hash = `#${btn.dataset.route}`;
});
window.addEventListener("hashchange", render);

function nav(route, params = {}) {
  const q = new URLSearchParams(params).toString();
  location.hash = `#${route}${q ? "?" + q : ""}`;
}

// ---------- helpers ----------

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

async function api(path, opts) {
  const res = await fetch(`/api${path}`, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.status === 204 ? null : res.json();
}

async function loadProjects() {
  state.projects = await api("/projects");
}
async function loadScenarios() {
  state.scenarios = await api("/scenarios");
}
async function loadMerchantConfig() {
  state.merchantConfig = await api("/merchant/config");
}

// ================== Screen 1: Setup ==================

async function renderSetup() {
  await Promise.all([loadProjects(), loadMerchantConfig()]);
  screenEl.innerHTML = `
    <div class="screen-header">
      <h1>Project setup</h1>
      <p>Register the staging application PayChaos will run chaos scenarios against. The bundled sample ticketing app is registered automatically so you can try scenarios with zero setup.</p>
    </div>

    <div class="section-title">Registered projects</div>
    <div class="grid cols-2" id="project-list"></div>

    <div class="section-title">Register a new project</div>
    <div class="card" style="max-width:520px">
      <form id="project-form">
        <div class="field"><label>Name</label><input name="name" required placeholder="Checkout service (staging)" /></div>
        <div class="field"><label>Domain type</label>
          <select name="domain_type">
            <option value="ticketing">ticketing</option>
            <option value="ecommerce">ecommerce (not wired in MVP)</option>
            <option value="subscriptions">subscriptions (not wired in MVP)</option>
          </select>
        </div>
        <div class="field"><label>Base URL</label><input name="base_url" required placeholder="https://staging.example.com" /></div>
        <div class="field"><label>Webhook URL</label><input name="webhook_url" required placeholder="https://staging.example.com/webhook" /></div>
        <div class="field"><label>Mode</label>
          <select name="mode">
            <option value="synthetic">synthetic (no real payment rails)</option>
            <option value="razorpay-test">razorpay-test (rzp_test_ keys)</option>
          </select>
        </div>
        <div class="field"><label>Razorpay test key id (optional)</label><input name="razorpay_key_id" placeholder="rzp_test_..." /></div>
        <button class="btn primary" type="submit">Register project</button>
        <span class="muted" id="project-form-error" style="font-size:12px;margin-left:10px"></span>
      </form>
    </div>

    <div class="section-title">Sample app runtime</div>
    <div class="callout">
      The bundled sample ticketing app is running locally at
      <span class="mono">${esc(state.merchantConfig.base_url || "")}</span>.
      Its idempotency fix and DB-failure simulation can be toggled from
      the <a href="#runner" style="color:var(--brass)">Runner</a> screen so you can watch BLOCK → PASS live.
    </div>
  `;

  renderProjectList();

  document.getElementById("project-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = new FormData(e.target);
    const payload = Object.fromEntries(form.entries());
    const errEl = document.getElementById("project-form-error");
    errEl.textContent = "";
    try {
      await api("/projects", { method: "POST", body: JSON.stringify(payload) });
      e.target.reset();
      await loadProjects();
      renderProjectList();
    } catch (err) {
      errEl.textContent = err.message;
    }
  });
}

function renderProjectList() {
  const el = document.getElementById("project-list");
  if (!state.projects.length) {
    el.innerHTML = `<div class="empty-state">No projects registered yet.</div>`;
    return;
  }
  el.innerHTML = state.projects
    .map(
      (p) => `
      <div class="project-card">
        <h3>${esc(p.name)}</h3>
        <p class="mono">${esc(p.base_url)}</p>
        <div class="tag-row">
          <span class="pill">${esc(p.domain_type)}</span>
          <span class="pill">${esc(p.mode)}</span>
        </div>
        <div class="row">
          <button class="btn" data-check="${p.id}">Check connectivity</button>
          <span class="muted mono" id="check-${p.id}" style="font-size:11px"></span>
        </div>
      </div>`
    )
    .join("");

  el.querySelectorAll("[data-check]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const id = btn.dataset.check;
      const out = document.getElementById(`check-${id}`);
      out.textContent = "checking...";
      try {
        const r = await api(`/projects/${id}/check`, { method: "POST" });
        out.textContent = r.ok ? `ok · ${r.latency_ms}ms` : `unreachable · ${r.error || r.status}`;
        out.style.color = r.ok ? "var(--pass)" : "var(--blocked)";
      } catch (e) {
        out.textContent = "check failed";
        out.style.color = "var(--blocked)";
      }
    })
  );
}

// ================== Screen 2: Scenario library ==================

async function renderScenarios() {
  await loadScenarios();
  screenEl.innerHTML = `
    <div class="screen-header">
      <h1>Scenario library</h1>
      <p>Each card is a reproducible chaos scenario (§10 YAML format). Pick one to open it in the Runner.</p>
    </div>

    <div class="card" style="margin-bottom:22px">
      <div class="row between" style="margin-bottom:8px">
        <div style="font-family:var(--font-display);font-weight:600;font-size:14px">Generate a scenario from a description</div>
        <span class="pill mono" id="ai-mode-pill">checking...</span>
      </div>
      <div class="row">
        <input id="generate-input" style="flex:1" placeholder="e.g. the refund webhook is delivered three times in a row" />
        <button class="btn primary" id="generate-btn">Generate</button>
      </div>
      <div id="generate-result" style="margin-top:12px"></div>
    </div>

    <div class="grid cols-3" id="scenario-list"></div>
  `;

  api("/ai/status").then((s) => {
    const pill = document.getElementById("ai-mode-pill");
    if (pill) {
      pill.textContent = s.configured ? `AI: ${s.provider} connected` : "AI: heuristic mode";
      pill.style.color = s.configured ? "var(--pass)" : "var(--warn)";
    }
  });

  renderScenarioCards();

  document.getElementById("generate-btn").addEventListener("click", async () => {
    const input = document.getElementById("generate-input");
    const resultEl = document.getElementById("generate-result");
    const description = input.value.trim();
    if (!description) return;
    resultEl.innerHTML = `<span class="muted mono" style="font-size:12px">generating...</span>`;
    try {
      const result = await api("/generate", { method: "POST", body: JSON.stringify({ description }) });
      const s = result.scenario;
      resultEl.innerHTML = `
        <div class="callout">
          <div class="row between" style="margin-bottom:8px">
            <strong>${esc(s.name)}</strong>
            <span class="pill">${result.source === "ai" ? "AI-generated" : "heuristic"}</span>
          </div>
          <div style="margin-bottom:8px">${result.notes.map((n) => `<div class="muted" style="font-size:12px">• ${esc(n)}</div>`).join("")}</div>
          <div class="mono" style="font-size:11.5px;white-space:pre-wrap;background:var(--bg);padding:10px;border-radius:6px;border:1px solid var(--border-soft);max-height:220px;overflow:auto">${esc(JSON.stringify(s, null, 2))}</div>
          <div class="row" style="margin-top:10px">
            <button class="btn primary" id="save-generated">Save to library</button>
          </div>
        </div>`;
      document.getElementById("save-generated").addEventListener("click", async () => {
        await api("/generate/save", { method: "POST", body: JSON.stringify({ name: s.name, scenario: s }) });
        await loadScenarios();
        renderScenarioCards();
        resultEl.innerHTML = `<div class="callout"><strong>${esc(s.name)}</strong> saved — it now appears in the library below.</div>`;
      });
    } catch (err) {
      resultEl.innerHTML = `<span style="color:var(--blocked);font-size:12px">${esc(err.message)}</span>`;
    }
  });
}

function renderScenarioCards() {
  const el = document.getElementById("scenario-list");
  el.innerHTML = state.scenarios
    .map(
      (s) => `
      <div class="scenario-card">
        <h3>${esc(s.name)}</h3>
        <p>${esc((s.description || "").trim().split("\n")[0])}</p>
        <div class="tag-row">
          <span class="pill severity-${esc(s.severity)}">${esc(s.severity)}</span>
          <span class="pill">${esc(s.difficulty || "—")}</span>
          <span class="pill">~${esc(s.estimated_duration_seconds ?? "?")}s</span>
        </div>
        <div class="row" style="gap:8px">
          <button class="btn primary" data-run="${esc(s.name)}">Run</button>
          <button class="btn" data-fuzz="${esc(s.name)}">Fuzz</button>
        </div>
      </div>`
    )
    .join("");
  el.querySelectorAll("[data-run]").forEach((btn) =>
    btn.addEventListener("click", () => nav("runner", { scenario: btn.dataset.run }))
  );
  el.querySelectorAll("[data-fuzz]").forEach((btn) =>
    btn.addEventListener("click", () => nav("fuzz", { scenario: btn.dataset.fuzz }))
  );
}

// ================== Screen 3: Test runner ==================

let activeSource = null;

async function renderRunner(params) {
  await Promise.all([loadScenarios(), loadProjects(), loadMerchantConfig()]);
  const scenarioName = params.scenario || state.pendingScenario || state.scenarios[0]?.name;
  state.pendingScenario = scenarioName;
  const scenario = state.scenarios.find((s) => s.name === scenarioName);

  screenEl.innerHTML = `
    <div class="screen-header">
      <h1>Test runner</h1>
      <p>Fires the injector against the sample merchant app (or a registered project) and streams the live event log.</p>
    </div>

    <div class="card">
      <div class="row between">
        <div class="field" style="flex:1;min-width:220px">
          <label>Scenario</label>
          <select id="scenario-select">
            ${state.scenarios.map((s) => `<option value="${esc(s.name)}" ${s.name === scenarioName ? "selected" : ""}>${esc(s.name)} [${esc(s.severity)}]</option>`).join("")}
          </select>
        </div>
        <div class="field" style="flex:1;min-width:220px">
          <label>Target</label>
          <select id="project-select">
            <option value="">Bundled sample app (embedded)</option>
            ${state.projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}
          </select>
        </div>
      </div>

      <div class="toggle-row" style="margin-bottom:10px">
        <div class="switch ${state.merchantConfig.idempotent ? "on" : ""}" id="idempotent-switch"></div>
        <div>
          <div style="font-size:13px;font-weight:600">Idempotency fix enabled</div>
          <div class="muted" style="font-size:11.5px">Toggle off to reproduce the duplicate-webhook bug, on to see it pass.</div>
        </div>
      </div>

      <div class="row">
        <button class="btn primary" id="run-btn">Run scenario</button>
        <span class="muted mono" id="run-status" style="font-size:12px"></span>
      </div>

      <div class="progress-track" id="progress-track" style="display:none"><div class="progress-fill" id="progress-fill"></div></div>
      <div class="log-console" id="log-console" style="display:none"></div>
    </div>

    ${scenario ? `<div class="callout" style="margin-top:14px"><strong>${esc(scenario.name)}</strong> — ${esc((scenario.description || "").trim())}</div>` : ""}
  `;

  const switchEl = document.getElementById("idempotent-switch");
  switchEl.addEventListener("click", async () => {
    const next = !state.merchantConfig.idempotent;
    switchEl.classList.toggle("on", next);
    state.merchantConfig.idempotent = next;
    await api("/merchant/config", { method: "POST", body: JSON.stringify({ idempotent: next }) });
  });

  document.getElementById("scenario-select").addEventListener("change", (e) => {
    state.pendingScenario = e.target.value;
  });

  document.getElementById("run-btn").addEventListener("click", () => startRun());
}

async function startRun() {
  const scenarioName = document.getElementById("scenario-select").value;
  const projectId = document.getElementById("project-select").value || undefined;
  const runBtn = document.getElementById("run-btn");
  const statusEl = document.getElementById("run-status");
  const logEl = document.getElementById("log-console");
  const trackEl = document.getElementById("progress-track");
  const fillEl = document.getElementById("progress-fill");

  runBtn.disabled = true;
  statusEl.textContent = "starting...";
  logEl.style.display = "block";
  logEl.textContent = "";
  trackEl.style.display = "block";
  fillEl.className = "progress-fill";

  if (activeSource) activeSource.close();

  try {
    const { run_id, stream_url } = await api("/run", {
      method: "POST",
      body: JSON.stringify({ scenario: scenarioName, project_id: projectId }),
    });
    statusEl.textContent = `run ${run_id} streaming...`;

    activeSource = new EventSource(stream_url);
    activeSource.onmessage = (msg) => {
      const evt = JSON.parse(msg.data);
      if (evt.type === "log") {
        logEl.textContent += evt.line + "\n";
        logEl.scrollTop = logEl.scrollHeight;
      } else if (evt.type === "done") {
        const verdict = evt.result.verdict;
        fillEl.className = `progress-fill ${verdict === "PASS" ? "done" : "blocked-anim"}`;
        logEl.textContent += `\n=== ${verdict} ===\n`;
        logEl.classList.add(verdict === "PASS" ? "line-done" : "line-error");
        statusEl.textContent = `finished: ${verdict}`;
        runBtn.disabled = false;
        state.lastRun = evt.result;
        activeSource.close();
        setTimeout(() => nav("report", { id: evt.result.saved_run_id }), 700);
      } else if (evt.type === "error") {
        logEl.textContent += `\nERROR: ${evt.message}\n`;
        statusEl.textContent = "error";
        runBtn.disabled = false;
        activeSource.close();
      }
    };
    activeSource.onerror = () => {
      runBtn.disabled = false;
    };
  } catch (err) {
    statusEl.textContent = `failed to start: ${err.message}`;
    runBtn.disabled = false;
  }
}

// ================== Screen 3.5: Chaos fuzzer ==================

let activeFuzzSource = null;

async function renderFuzz(params) {
  await loadScenarios();
  const scenarioName = params.scenario || state.scenarios[0]?.name;

  screenEl.innerHTML = `
    <div class="screen-header">
      <h1>Chaos fuzzer</h1>
      <p>Sweeps a matrix of duplicate/delay/drop/DB-failure variations against one scenario's event type — same deterministic engine, ten variations at once.</p>
    </div>

    <div class="card">
      <div class="field" style="max-width:320px">
        <label>Base scenario</label>
        <select id="fuzz-scenario-select">
          ${state.scenarios.map((s) => `<option value="${esc(s.name)}" ${s.name === scenarioName ? "selected" : ""}>${esc(s.name)}</option>`).join("")}
        </select>
      </div>
      <div class="row">
        <button class="btn primary" id="fuzz-btn">Run fuzz matrix</button>
        <span class="muted mono" id="fuzz-status" style="font-size:12px"></span>
      </div>
      <div class="progress-track" id="fuzz-progress" style="display:none"><div class="progress-fill" id="fuzz-progress-fill"></div></div>
      <div class="log-console" id="fuzz-log" style="display:none;height:160px"></div>
      <div id="fuzz-results" style="margin-top:14px"></div>
    </div>
  `;

  document.getElementById("fuzz-btn").addEventListener("click", startFuzz);
}

async function startFuzz() {
  const scenarioName = document.getElementById("fuzz-scenario-select").value;
  const btn = document.getElementById("fuzz-btn");
  const statusEl = document.getElementById("fuzz-status");
  const logEl = document.getElementById("fuzz-log");
  const trackEl = document.getElementById("fuzz-progress");
  const fillEl = document.getElementById("fuzz-progress-fill");
  const resultsEl = document.getElementById("fuzz-results");

  btn.disabled = true;
  statusEl.textContent = "starting...";
  logEl.style.display = "block";
  logEl.textContent = "";
  trackEl.style.display = "block";
  fillEl.className = "progress-fill";
  resultsEl.innerHTML = "";

  if (activeFuzzSource) activeFuzzSource.close();

  try {
    const { fuzz_id, stream_url } = await api("/fuzz", { method: "POST", body: JSON.stringify({ scenario: scenarioName }) });
    statusEl.textContent = `${fuzz_id} streaming...`;

    activeFuzzSource = new EventSource(stream_url);
    activeFuzzSource.onmessage = (msg) => {
      const evt = JSON.parse(msg.data);
      if (evt.type === "log") {
        logEl.textContent += evt.line + "\n";
        logEl.scrollTop = logEl.scrollHeight;
      } else if (evt.type === "done") {
        const passed = evt.result.variations.filter((v) => v.verdict === "PASS").length;
        const total = evt.result.variations.length;
        fillEl.className = `progress-fill ${passed === total ? "done" : "blocked-anim"}`;
        statusEl.textContent = `finished: ${passed}/${total} passed`;
        btn.disabled = false;
        resultsEl.innerHTML = `
          <table>
            <thead><tr><th>Variation</th><th>Verdict</th><th>Failed invariants</th></tr></thead>
            <tbody>
              ${evt.result.variations
                .map(
                  (v) => `<tr class="status-${v.verdict}"><td>${esc(v.label)}</td><td class="status-cell">${esc(v.verdict)}</td><td class="muted mono" style="font-size:11.5px">${esc(v.failed_invariants.join(", ") || "—")}</td></tr>`
                )
                .join("")}
            </tbody>
          </table>`;
        activeFuzzSource.close();
      } else if (evt.type === "error") {
        logEl.textContent += `\nERROR: ${evt.message}\n`;
        statusEl.textContent = "error";
        btn.disabled = false;
        activeFuzzSource.close();
      }
    };
    activeFuzzSource.onerror = () => {
      btn.disabled = false;
    };
  } catch (err) {
    statusEl.textContent = `failed to start: ${err.message}`;
    btn.disabled = false;
  }
}

// ================== Screen 4: Result report ==================

async function renderReport(params) {
  let run = state.lastRun;
  if (params.id) {
    try {
      run = await api(`/runs/${params.id}`);
    } catch (e) {
      run = null;
    }
  }

  if (!run) {
    screenEl.innerHTML = `
      <div class="screen-header"><h1>Result report</h1><p>No run selected yet.</p></div>
      <div class="empty-state">Run a scenario from the <a href="#scenarios" style="color:var(--brass)">Scenario library</a> to see a report here.</div>
    `;
    return;
  }

  const verdict = run.verdict;
  const gateClass = verdict === "PASS" ? "open" : "closed";
  const copyClass = verdict === "PASS" ? "pass" : verdict === "BLOCKED" ? "blocked" : verdict === "FAIL" ? "fail" : "inconclusive";
  const label = verdict === "BLOCKED" ? "RELEASE BLOCKED" : verdict;

  const maskedPayment = maskLike(run.payment_id);
  const maskedOrder = maskLike(run.order_id);

  screenEl.innerHTML = `
    <div class="screen-header">
      <h1>Result report</h1>
      <p>Scenario <span class="mono">${esc(run.scenario)}</span> · severity ${esc(run.severity)}</p>
    </div>

    <div class="verdict-gate">
      <div class="turnstile ${gateClass}"><span class="bar"></span><span class="bar"></span><span class="bar"></span></div>
      <div class="verdict-copy ${copyClass}">
        <div class="verdict-label">${esc(label)}</div>
        <div class="verdict-meta">payment ${esc(maskedPayment)} · order ${esc(maskedOrder)} · ${fmtTime(run.started_at)} → ${fmtTime(run.completed_at)}</div>
      </div>
      <div class="spacer"></div>
      <div class="row" style="gap:8px">
        <a class="btn" href="/api/runs/${esc(params.id || "")}/report.html" target="_blank">Open HTML</a>
        <a class="btn" href="/api/runs/${esc(params.id || "")}/report.md" target="_blank">Open Markdown</a>
      </div>
    </div>

    <div class="section-title">Event timeline</div>
    <div class="card">
      <table>
        <thead><tr><th>#</th><th>Event</th><th>HTTP</th><th>Latency</th><th>Dropped</th></tr></thead>
        <tbody>
          ${run.deliveries.map((d) => `<tr><td>${d.delivery_number}</td><td class="mono">${esc(d.event_type)}</td><td>${d.http_status ?? "—"}</td><td>${d.latency_ms}ms</td><td>${d.dropped ? "yes" : "no"}</td></tr>`).join("")}
        </tbody>
      </table>
    </div>

    <div class="section-title">Invariant results</div>
    <div class="card">
      <table>
        <thead><tr><th>Invariant</th><th>Expected</th><th>Actual</th><th>Status</th></tr></thead>
        <tbody>
          ${run.invariant_results
            .map(
              (r) => `<tr class="status-${r.status}"><td>${esc(r.name)}</td><td class="mono">${esc(r.expected)}</td><td class="mono">${esc(r.actual)}</td><td class="status-cell">${r.status}</td></tr>`
            )
            .join("")}
        </tbody>
      </table>
    </div>

    ${
      run.likely_cause
        ? `
      <div class="section-title">Root cause &amp; remediation
        <span class="pill" style="margin-left:8px;vertical-align:middle">${run.explanation_source === "ai" ? "AI-narrated" : "template"}</span>
      </div>
      <div class="card" style="display:flex;flex-direction:column;gap:10px">
        <div><strong>Likely cause</strong><div class="muted" style="margin-top:3px">${esc(run.likely_cause)}</div></div>
        <div><strong>Business impact</strong><div class="muted" style="margin-top:3px">${esc(run.business_impact)}</div></div>
        <div><strong>Suggested fix</strong><div class="muted" style="margin-top:3px">${esc(run.suggested_fix)}</div></div>
      </div>`
        : ""
    }
  `;
}

function maskLike(id) {
  if (!id) return "";
  if (id.length <= 6) return "*".repeat(id.length);
  const visible = id.slice(-4);
  const prefixEnd = id.indexOf("_") + 1;
  return `${id.slice(0, prefixEnd)}${"*".repeat(4)}${visible}`;
}

// ================== Screen 5: Release history ==================

async function renderHistory() {
  state.history = await api("/runs");
  const { runs, totals } = state.history;

  screenEl.innerHTML = `
    <div class="screen-header">
      <h1>Release history</h1>
      <p>Every run persisted locally (SQLite), chained with tamper-evident hashes. Click a row to reopen its report.</p>
    </div>

    <div class="row" style="margin-bottom:14px">
      <button class="btn" id="verify-audit-btn">Verify audit chain</button>
      <span class="mono" id="audit-result" style="font-size:12px"></span>
    </div>

    <div class="grid cols-3" style="margin-bottom:22px">
      ${["PASS", "BLOCKED", "FAIL", "INCONCLUSIVE"]
        .map(
          (k) => `
        <div class="card" style="text-align:center">
          <div class="mono muted" style="font-size:11px;text-transform:uppercase;letter-spacing:.05em">${k}</div>
          <div style="font-family:var(--font-display);font-size:26px;font-weight:700;margin-top:4px;color:${k === "PASS" ? "var(--pass)" : k === "BLOCKED" || k === "FAIL" ? "var(--blocked)" : "var(--warn)"}">${totals[k] ?? 0}</div>
        </div>`
        )
        .join("")}
    </div>

    <div class="card">
      ${
        runs.length
          ? `<table>
        <thead><tr><th>Scenario</th><th>Severity</th><th>Status</th><th>Payment</th><th>Started</th><th>Mode</th></tr></thead>
        <tbody>
          ${runs
            .map(
              (r) => `<tr class="clickable status-${r.status}" data-id="${r.id}">
              <td>${esc(r.scenario_name)}</td>
              <td>${esc(r.severity)}</td>
              <td class="status-cell">${esc(r.status === "BLOCKED" ? "BLOCKED" : r.status)}</td>
              <td class="mono">${esc(maskLike(r.payment_id))}</td>
              <td class="mono">${fmtTime(r.started_at)}</td>
              <td>${r.idempotent_mode ? "idempotent" : "default"}</td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>`
          : `<div class="empty-state">No runs yet — try one from the Scenario library.</div>`
      }
    </div>
  `;

  screenEl.querySelectorAll("tr[data-id]").forEach((tr) =>
    tr.addEventListener("click", () => nav("report", { id: tr.dataset.id }))
  );

  document.getElementById("verify-audit-btn").addEventListener("click", async () => {
    const out = document.getElementById("audit-result");
    out.textContent = "verifying...";
    try {
      const r = await api("/audit/verify");
      out.textContent = r.valid ? `✓ intact — ${r.total_rows} row(s)` : `✗ broken at ${r.broken_at_id}`;
      out.style.color = r.valid ? "var(--pass)" : "var(--blocked)";
    } catch (e) {
      out.textContent = "verification failed";
      out.style.color = "var(--blocked)";
    }
  });
}

// ---------- boot ----------

if (!location.hash) location.hash = "#scenarios";
render();
