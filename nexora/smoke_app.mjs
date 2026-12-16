#!/usr/bin/env node
// Opens a built Nexora IDE and checks what verify_app.sh cannot see from the
// files: that the app starts, that the workbench draws, that the Nexora IDE
// extension is running in it (its status bar items), and that the Agents item
// opens the bundled Nexora Code's Runtime Agents view.
//
// usage: node nexora/smoke_app.mjs "<path to Nexora IDE.app>" [--screenshot <png>] [--log <file>]
//
// The app is started on a profile of its own in a temporary folder, with no
// key and no workspace of anybody's, and is driven over the Chromium debugging
// port on 127.0.0.1. Nothing is installed and nothing outside that folder is
// written. Needs Node 22 or later (global WebSocket). No dependencies.
//
// SMOKE_EXPECT_AGENTS=0 skips the Agents checks: for trying the script against
// an older build that has no Agents item.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args.splice(at, 2)[1] : undefined;
};
const screenshot = flag("--screenshot");
const logFile = flag("--log");
const app = args[0] ? resolve(args[0]) : undefined;
if (!app) {
  console.error('usage: node nexora/smoke_app.mjs "<path to Nexora IDE.app>" [--screenshot <png>] [--log <file>]');
  process.exit(2);
}

const PORT = Number(process.env.SMOKE_PORT ?? 9377);
const EXPECT_AGENTS = process.env.SMOKE_EXPECT_AGENTS !== "0";
const START_MS = 180_000;
const ITEM_MS = 120_000;
const VIEW_MS = 60_000;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const report = { app, checks: [] };
const pass = (name, detail) => {
  report.checks.push({ name, ok: true, ...(detail === undefined ? {} : { detail }) });
  console.log(`ok    ${name}${detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
};

const executable = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", join(app, "Contents", "Info.plist")], { encoding: "utf8" }).trim();
const root = mkdtempSync(join(tmpdir(), "nexora-ide-smoke-"));
const profile = join(root, "profile");
const workspace = join(root, "workspace");
mkdirSync(join(profile, "User"), { recursive: true });
mkdirSync(workspace);
writeFileSync(
  join(profile, "User", "settings.json"),
  JSON.stringify({ "workbench.startupEditor": "none", "telemetry.telemetryLevel": "off", "update.mode": "none", "security.workspace.trust.enabled": false })
);

// A parent editor's own variables would make the app start as a plain Node process, or talk to that editor.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "ELECTRON_RUN_AS_NODE" && !name.startsWith("VSCODE_")));
const out = logFile ? openSync(logFile, "w") : "ignore";
const child = spawn(
  join(app, "Contents", "MacOS", executable),
  [
    "--user-data-dir",
    profile,
    "--extensions-dir",
    join(root, "extensions"),
    `--remote-debugging-port=${PORT}`,
    "--skip-welcome",
    "--skip-release-notes",
    "--disable-workspace-trust",
    "--disable-updates",
    workspace
  ],
  { env, stdio: ["ignore", out, out] }
);
let exited;
child.on("exit", (code, signal) => {
  exited = { code, signal };
});

let socket;
let failure;
try {
  // 1. The app starts and a workbench window answers on the debugging port.
  let target;
  const began = Date.now();
  while (!target) {
    if (exited) throw new Error(`the app exited before it opened a window (${JSON.stringify(exited)})`);
    if (Date.now() - began > START_MS) throw new Error(`no workbench window after ${START_MS / 1000} s`);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = targets.find((entry) => entry.type === "page" && /workbench/.test(entry.url ?? ""));
    } catch {
      // Not listening yet.
    }
    if (!target) await sleep(1000);
  }
  pass("the app starts and opens a workbench window", `${Math.round((Date.now() - began) / 1000)} s`);

  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((opened, refused) => {
    socket.onopen = opened;
    socket.onerror = () => refused(new Error("could not attach to the workbench window"));
  });
  let next = 0;
  const waiting = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const done = waiting.get(message.id);
    if (done) {
      waiting.delete(message.id);
      done(message);
    }
  };
  const send = (method, params = {}) =>
    new Promise((done) => {
      const id = ++next;
      waiting.set(id, done);
      socket.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const answer = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (answer.result?.exceptionDetails) throw new Error(`the page threw: ${JSON.stringify(answer.result.exceptionDetails).slice(0, 400)}`);
    return answer.result?.result?.value;
  };
  /** Ask the page until `ready(value)` holds or the time is up; the last value comes back either way. */
  const until = async (expression, ready, ms) => {
    const started = Date.now();
    let value;
    for (;;) {
      value = await evaluate(expression);
      if (ready(value) || Date.now() - started > ms) return value;
      await sleep(1500);
    }
  };

  const STATUS = `[...document.querySelectorAll('.statusbar-item')].map((item) => (item.textContent || '').trim()).filter(Boolean)`;
  const PANES = `[...document.querySelectorAll('.pane-header')].map((header) => ({ title: (header.textContent || '').trim().slice(0, 40), open: header.getAttribute('aria-expanded') === 'true' }))`;

  // 2. The workbench draws, and the Nexora IDE extension is running in it: the status bar items are its own.
  const wanted = EXPECT_AGENTS ? /Agents/ : /Engine/;
  const status = await until(STATUS, (items) => Array.isArray(items) && items.some((text) => wanted.test(text)), ITEM_MS);
  if (!Array.isArray(status) || !status.length) throw new Error("the workbench drew no status bar");
  if (!status.some((text) => wanted.test(text))) throw new Error(`the Nexora IDE extension's ${EXPECT_AGENTS ? "Agents" : "Engine"} item is not in the status bar: ${JSON.stringify(status)}`);
  pass(`the Nexora IDE extension is running: its ${EXPECT_AGENTS ? "Agents" : "Engine"} item is in the status bar`, status.filter((text) => /Agents|Engine|Nexora/i.test(text)));

  if (EXPECT_AGENTS) {
    // 3. The Agents item opens the bundled Nexora Code's Runtime Agents view.
    const before = await evaluate(PANES);
    await evaluate(`(() => { const item = [...document.querySelectorAll('.statusbar-item')].find((entry) => /Agents/.test(entry.textContent || '')); (item.querySelector('a') || item).click(); return true; })()`);
    const panes = await until(PANES, (list) => Array.isArray(list) && list.some((pane) => pane.title.startsWith("Runtime Agents") && pane.open), VIEW_MS);
    const view = Array.isArray(panes) ? panes.find((pane) => pane.title.startsWith("Runtime Agents")) : undefined;
    if (!view) throw new Error(`clicking Agents did not show a Runtime Agents view. Views before: ${JSON.stringify(before)}; after: ${JSON.stringify(panes)}`);
    if (!view.open) throw new Error(`the Runtime Agents view is there but stayed closed: ${JSON.stringify(panes)}`);
    pass("the Agents item opens the Runtime Agents view", panes.map((pane) => `${pane.title}${pane.open ? " (open)" : ""}`));

    // What the view says with no key: read for the record, not judged — the wording is Nexora Code's.
    const rows = await until(
      `(() => { const header = [...document.querySelectorAll('.pane-header')].find((entry) => (entry.textContent || '').trim().startsWith('Runtime Agents')); const pane = header && header.closest('.pane'); return pane ? [...pane.querySelectorAll('.monaco-list-row, .welcome-view-content, .message')].map((row) => (row.getAttribute('aria-label') || row.textContent || '').trim().slice(0, 120)).filter(Boolean).slice(0, 6) : []; })()`,
      (list) => Array.isArray(list) && list.length > 0,
      20_000
    );
    report.runtimeAgentsView = rows;
    console.log(`note  the Runtime Agents view, with no key, shows: ${JSON.stringify(rows)}`);
  }

  if (screenshot) {
    const shot = await send("Page.captureScreenshot", { format: "png" });
    if (shot.result?.data) {
      writeFileSync(screenshot, Buffer.from(shot.result.data, "base64"));
      console.log(`note  screenshot written to ${screenshot}`);
    }
  }
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
  report.checks.push({ name: "failed", ok: false, detail: failure });
  console.error(`FAIL  ${failure}`);
} finally {
  try {
    socket?.close();
  } catch {
    // Already gone.
  }
  if (!exited) {
    child.kill("SIGTERM");
    for (let waited = 0; !exited && waited < 10_000; waited += 250) await sleep(250);
    if (!exited) child.kill("SIGKILL");
  }
  // The app's helpers let go of the profile a moment after it; a folder that will not go is the runner's to clean.
  await sleep(1000);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    // Left for the system's own cleanup of the temporary folder.
  }
}

console.log(JSON.stringify(report));
process.exit(failure ? 1 : 0);
