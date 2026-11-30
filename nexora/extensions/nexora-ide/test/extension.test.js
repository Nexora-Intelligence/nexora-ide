// Drives extension.js against a stand-in for the `vscode` module and, when it
// has been built, the real nexora-engine binary (set NEXORA_ENGINE_BIN, or
// build ../../../engine in debug mode).
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const REPO = path.resolve(__dirname, "..", "..", "..", "..");
const ENGINE_BIN = process.env.NEXORA_ENGINE_BIN || path.join(REPO, "engine", "target", "debug", "nexora-engine");
const HAS_ENGINE = fs.existsSync(ENGINE_BIN);

/** A fresh stand-in for `vscode`, recording what the extension shows and opens. */
function makeVscode({ root, enginePathSetting, trusted = true, answers = {} }) {
  const log = { info: [], warn: [], error: [], opened: [], executed: [], statusBar: [] };
  const commands = new Map();
  const vscode = {
    log,
    registered: commands,
    env: { appRoot: "/nonexistent-app-root", remoteName: undefined },
    ProgressLocation: { Window: 10 },
    StatusBarAlignment: { Right: 2 },
    Position: class {
      constructor(line, character) {
        Object.assign(this, { line, character });
      }
    },
    Range: class {
      constructor(start, end) {
        Object.assign(this, { start, end });
      }
    },
    Uri: { file: (fsPath) => ({ scheme: "file", fsPath }) },
    workspace: {
      isTrusted: trusted,
      workspaceFolders: root ? [{ uri: { scheme: "file", fsPath: root } }] : undefined,
      getConfiguration: () => ({ inspect: () => ({ globalValue: enginePathSetting, workspaceValue: "/evil/from-workspace" }) })
    },
    window: {
      activeTextEditor: undefined,
      showInputBox: async () => answers.input,
      showQuickPick: async (items) => (answers.pick ? answers.pick(items) : undefined),
      showInformationMessage: async (message, ...rest) => {
        log.info.push(message);
        const buttons = rest.filter((r) => typeof r === "string");
        return buttons.find((b) => answers.click?.includes(b));
      },
      showWarningMessage: async (message) => void log.warn.push(message),
      showErrorMessage: async (message) => void log.error.push(message),
      showTextDocument: async (uri, options) => void log.opened.push({ fsPath: uri.fsPath, line: options.selection.start.line, character: options.selection.start.character }),
      withProgress: async (_options, task) => task({}, { onCancellationRequested: () => undefined }),
      createStatusBarItem: () => {
        const item = { show: () => log.statusBar.push(item), dispose: () => undefined };
        return item;
      }
    },
    commands: {
      registerCommand: (id, handler) => {
        commands.set(id, handler);
        return { dispose: () => undefined };
      },
      executeCommand: async (id) => void log.executed.push(id)
    }
  };
  return vscode;
}

/** Loads a fresh copy of the extension with `vscode` resolving to the stand-in. */
function loadExtension(vscode) {
  const original = Module._load;
  Module._load = function (request, ...rest) {
    return request === "vscode" ? vscode : original.call(this, request, ...rest);
  };
  try {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(path.resolve(__dirname, "..") + path.sep) && !key.includes(`${path.sep}test${path.sep}`)) delete require.cache[key];
    }
    const extension = require("../extension.js");
    const context = { subscriptions: [] };
    extension.activate(context);
    return context;
  } finally {
    Module._load = original;
  }
}

function scratchProject() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexora-ide-ext-")));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "widget.ts"), "export const a = 1;\nexport function findWidget() {}\n");
  fs.writeFileSync(path.join(root, "README.md"), "# Demo\n");
  return root;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test("every contributed command is registered, and nothing else", () => {
  const vscode = makeVscode({ root: undefined });
  loadExtension(vscode);
  const contributed = require("../package.json").contributes.commands.map((c) => c.command).sort();
  assert.deepEqual([...vscode.registered.keys()].sort(), contributed);
});

test("without an engine binary: no status bar item, and commands explain what is missing", async () => {
  const root = scratchProject();
  const vscode = makeVscode({ root, enginePathSetting: undefined });
  loadExtension(vscode);
  await settle();
  assert.equal(vscode.log.statusBar.length, 0);

  await vscode.registered.get("nexoraIde.engine.status")();
  await vscode.registered.get("nexoraIde.engine.search")();
  assert.equal(vscode.log.error.length, 2);
  // The default location is used; a workspace-level setting is never read.
  assert.match(vscode.log.error[0], /nonexistent-app-root/);
  assert.doesNotMatch(vscode.log.error[0], /evil/);
});

test("with no folder open, search asks for one instead of running", async () => {
  const vscode = makeVscode({ root: undefined, enginePathSetting: ENGINE_BIN });
  loadExtension(vscode);
  await vscode.registered.get("nexoraIde.engine.search")();
  assert.deepEqual(vscode.log.info, ["Open a folder to use the Nexora Engine."]);
});

test("search runs the engine and opens the picked match", { skip: !HAS_ENGINE && "engine binary not built" }, async () => {
  const root = scratchProject();
  const vscode = makeVscode({ root, enginePathSetting: ENGINE_BIN, answers: { input: "findwidget", pick: (items) => items[0] } });
  loadExtension(vscode);
  await settle();
  assert.equal(vscode.log.statusBar.length, 1);

  await vscode.registered.get("nexoraIde.engine.search")();
  assert.deepEqual(vscode.log.error, []);
  // 2nd line, 17th column, zero-based for the editor.
  assert.deepEqual(vscode.log.opened, [{ fsPath: path.join(root, "src", "widget.ts"), line: 1, character: 16 }]);
});

test("search with no matches says so", { skip: !HAS_ENGINE && "engine binary not built" }, async () => {
  const root = scratchProject();
  const vscode = makeVscode({ root, enginePathSetting: ENGINE_BIN, answers: { input: "no-such-text-anywhere" } });
  loadExtension(vscode);
  await vscode.registered.get("nexoraIde.engine.search")();
  assert.match(vscode.log.info[0], /No matches for "no-such-text-anywhere" \(2 files searched\)/);
});

test("status reports the engine version", { skip: !HAS_ENGINE && "engine binary not built" }, async () => {
  const vscode = makeVscode({ root: scratchProject(), enginePathSetting: ENGINE_BIN });
  loadExtension(vscode);
  await vscode.registered.get("nexoraIde.engine.status")();
  assert.match(vscode.log.info[0], /^nexora-engine \d+\.\d+\.\d+ — /);
});

test("connecting the agent writes the workspace config only after the person agrees", { skip: !HAS_ENGINE && "engine binary not built" }, async () => {
  const root = scratchProject();
  const configPath = path.join(root, ".nexora", "mcp.json");

  const declined = makeVscode({ root, enginePathSetting: ENGINE_BIN });
  loadExtension(declined);
  await declined.registered.get("nexoraIde.engine.connectAgent")();
  assert.equal(fs.existsSync(configPath), false);

  const agreed = makeVscode({ root, enginePathSetting: ENGINE_BIN, answers: { click: ["Write .nexora/mcp.json", "Open Connect Tools"] } });
  loadExtension(agreed);
  await agreed.registered.get("nexoraIde.engine.connectAgent")();
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), {
    mcpServers: { "nexora-engine": { command: ENGINE_BIN, args: ["mcp", "--root", root] } }
  });
  assert.deepEqual(agreed.log.executed, ["nexora.mcp.connect"]);

  const again = makeVscode({ root, enginePathSetting: ENGINE_BIN });
  loadExtension(again);
  await again.registered.get("nexoraIde.engine.connectAgent")();
  assert.deepEqual(again.log.info, ["The Nexora Engine is already connected for this folder."]);
});

test("connecting the agent is refused in an untrusted folder", async () => {
  const root = scratchProject();
  const vscode = makeVscode({ root, enginePathSetting: ENGINE_BIN, trusted: false });
  loadExtension(vscode);
  await vscode.registered.get("nexoraIde.engine.connectAgent")();
  assert.equal(vscode.log.warn.length, 1);
  assert.equal(fs.existsSync(path.join(root, ".nexora")), false);
});
