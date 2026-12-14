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
/** The bundled agent's manifest before it had runtime agents, and with them. */
const OLDER_AGENT = { contributes: { views: { nexora: [{ id: "nexora.chat" }, { id: "nexora.goals" }] }, commands: [{ command: "nexora.goals.start" }] } };
const AGENT_WITH_MANAGER = {
  contributes: {
    views: { nexora: [{ id: "nexora.chat" }, { id: "nexora.goals" }, { id: "nexora.runtimeAgents" }] },
    commands: [{ command: "nexora.goals.start" }, { command: "nexora.runtimeAgents.run" }]
  }
};

function makeVscode({ root, enginePathSetting, trusted = true, answers = {}, appName = "Nexora IDE", agentInstalled = true, agentManifest = OLDER_AGENT, activeTextEditor, failCommands = [] }) {
  const log = { info: [], warn: [], error: [], opened: [], executed: [], statusBar: [] };
  const commands = new Map();
  const vscode = {
    log,
    registered: commands,
    failCommands,
    env: { appRoot: "/nonexistent-app-root", remoteName: undefined, appName },
    extensions: { getExtension: (id) => (agentInstalled && id === "nexora-intelligence.nexora-code" ? { id, packageJSON: agentManifest } : undefined) },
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
      activeTextEditor,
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
      executeCommand: async (id) => {
        if (failCommands.includes(id)) throw new Error(`command '${id}' not found`);
        log.executed.push(id);
      }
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
    const state = vscode.workspaceStateStore ?? new Map();
    const context = {
      subscriptions: [],
      workspaceState: { get: (key) => state.get(key), update: async (key, value) => void state.set(key, value) },
      state
    };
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

test("the agent panel is brought forward once per workspace, in Nexora IDE only", async () => {
  const first = makeVscode({ root: undefined });
  const context = loadExtension(first);
  await settle();
  assert.deepEqual(first.log.executed, ["workbench.view.extension.nexora"]);
  assert.equal(context.state.get("nexoraIde.agentPanelRevealed"), true);

  // Same workspace again: nothing is opened, so a panel the person closed stays closed.
  const again = makeVscode({ root: undefined });
  again.workspaceStateStore = context.state;
  loadExtension(again);
  await settle();
  assert.deepEqual(again.log.executed, []);

  const elsewhere = makeVscode({ root: undefined, appName: "Visual Studio Code" });
  loadExtension(elsewhere);
  await settle();
  assert.deepEqual(elsewhere.log.executed, []);

  const noAgent = makeVscode({ root: undefined, agentInstalled: false });
  loadExtension(noAgent);
  await settle();
  assert.deepEqual(noAgent.log.executed, []);
});

test("revealing the panel hands the keyboard back to a file that was open", async () => {
  const vscode = makeVscode({ root: undefined, activeTextEditor: { selection: { isEmpty: true } } });
  loadExtension(vscode);
  await settle();
  assert.deepEqual(vscode.log.executed, ["workbench.view.extension.nexora", "workbench.action.focusActiveEditorGroup"]);
});

test("a panel that could not be opened is tried again next launch", async () => {
  const vscode = makeVscode({ root: undefined, failCommands: ["workbench.view.extension.nexora"] });
  const context = loadExtension(vscode);
  await settle();
  assert.deepEqual(vscode.log.executed, []);
  assert.equal(context.state.get("nexoraIde.agentPanelRevealed"), undefined);
});

test("the agent manager: a status bar entry and two commands that hand over to Nexora Code", async () => {
  const vscode = makeVscode({ root: undefined, agentManifest: AGENT_WITH_MANAGER });
  loadExtension(vscode);
  await settle();
  const entry = vscode.log.statusBar.find((item) => item.command === "nexoraIde.agents.open");
  assert.equal(entry?.text, "$(hubot) Agents");
  vscode.log.executed.length = 0;

  await vscode.registered.get("nexoraIde.agents.open")();
  assert.deepEqual(vscode.log.executed, ["nexora.runtimeAgents.focus"]);
  await vscode.registered.get("nexoraIde.agents.run")();
  assert.deepEqual(vscode.log.executed, ["nexora.runtimeAgents.focus", "nexora.runtimeAgents.run"]);
  assert.deepEqual([vscode.log.info, vscode.log.warn], [[], []]);

  // Another editor running this extension: the commands work, and nothing is added to its status bar.
  const elsewhere = makeVscode({ root: undefined, agentManifest: AGENT_WITH_MANAGER, appName: "Visual Studio Code" });
  loadExtension(elsewhere);
  await settle();
  assert.equal(elsewhere.log.statusBar.some((item) => item.command === "nexoraIde.agents.open"), false);
  await elsewhere.registered.get("nexoraIde.agents.open")();
  assert.deepEqual(elsewhere.log.executed, ["nexora.runtimeAgents.focus"]);
});

test("with a bundled Nexora Code that has no runtime agents yet, the agent panel opens instead and says why", async () => {
  const vscode = makeVscode({ root: undefined });
  loadExtension(vscode);
  await settle();
  assert.equal(vscode.log.statusBar.some((item) => item.command === "nexoraIde.agents.open"), false, "no entry that would lead nowhere");
  vscode.log.executed.length = 0;

  await vscode.registered.get("nexoraIde.agents.open")();
  await vscode.registered.get("nexoraIde.agents.run")();
  assert.deepEqual(vscode.log.executed, ["workbench.view.extension.nexora", "workbench.view.extension.nexora"]);
  assert.equal(vscode.log.info.length, 2);
  assert.match(vscode.log.info[0], /has no runtime agents yet/);
});

test("the agent manager commands say so when Nexora Code is missing, cannot be opened, or declares nonsense", async () => {
  const missing = makeVscode({ root: undefined, agentInstalled: false });
  loadExtension(missing);
  await settle();
  await missing.registered.get("nexoraIde.agents.open")();
  await missing.registered.get("nexoraIde.agents.run")();
  assert.deepEqual(missing.log.executed, []);
  assert.equal(missing.log.warn.length, 2);
  assert.match(missing.log.warn[0], /not installed, or is disabled/);

  const broken = makeVscode({ root: undefined, agentManifest: AGENT_WITH_MANAGER, failCommands: ["nexora.runtimeAgents.focus", "nexora.runtimeAgents.run"] });
  loadExtension(broken);
  await settle();
  await broken.registered.get("nexoraIde.agents.open")();
  await broken.registered.get("nexoraIde.agents.run")();
  assert.equal(broken.log.warn.length, 2);

  // A manifest that is not the shape expected is read as "no manager"; activation and the commands do not throw.
  for (const agentManifest of [null, "text", {}, { contributes: null }, { contributes: { views: "nexora.runtimeAgents", commands: {} } }, { contributes: { views: { nexora: ["nexora.runtimeAgents", null, 7] }, commands: [null, "nexora.runtimeAgents.run"] } }]) {
    const odd = makeVscode({ root: undefined, agentManifest });
    loadExtension(odd);
    await settle();
    assert.equal(odd.log.statusBar.some((item) => item.command === "nexoraIde.agents.open"), false);
    odd.log.executed.length = 0;
    await odd.registered.get("nexoraIde.agents.open")();
    await odd.registered.get("nexoraIde.agents.run")();
    assert.equal(odd.log.executed.includes("nexora.runtimeAgents.focus"), false);
    assert.equal(odd.log.executed.includes("nexora.runtimeAgents.run"), false);
  }
});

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
  assert.equal(agreed.log.executed.at(-1), "nexora.mcp.connect");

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
