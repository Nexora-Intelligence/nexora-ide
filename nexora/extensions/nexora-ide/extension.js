// Nexora IDE's built-in extension: the editor's side of the native Nexora Engine.
"use strict";

const vscode = require("vscode");
const cp = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");

const engine = require("./lib/engine");

const SEARCH_MAX = 200;
const FILES_MAX = 50;
const RUN_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** The shipped engine, unless the person pointed user settings at another one. */
function enginePath() {
  // `scope: machine` already keeps workspaces from setting this; reading only the global value makes that explicit.
  const configured = vscode.workspace.getConfiguration("nexoraIde.engine").inspect("path")?.globalValue;
  if (typeof configured === "string" && configured.trim() !== "") return configured.trim();
  return engine.defaultEnginePath(vscode.env.appRoot, process.platform);
}

async function engineExists() {
  try {
    await fs.access(enginePath());
    return true;
  } catch {
    return false;
  }
}

/** Runs the engine and resolves with its stdout. A cancelled token kills the process. */
function runEngine(args, token) {
  return new Promise((resolve, reject) => {
    const child = cp.execFile(
      enginePath(),
      args,
      { timeout: RUN_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) reject(new Error(String(stderr).trim() || error.message));
        else resolve(String(stdout));
      }
    );
    token?.onCancellationRequested(() => child.kill());
  });
}

function missingEngineMessage() {
  return `The Nexora Engine was not found at ${enginePath()}. It ships inside Nexora IDE; in another editor, set "nexoraIde.engine.path" in your user settings.`;
}

/** The local folder to search: the only one open, or the one the person picks. */
async function pickRoot() {
  if (vscode.env.remoteName) {
    vscode.window.showWarningMessage("The Nexora Engine does not run in remote windows yet.");
    return undefined;
  }
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file");
  if (folders.length === 0) {
    vscode.window.showInformationMessage("Open a folder to use the Nexora Engine.");
    return undefined;
  }
  if (folders.length === 1) return folders[0].uri.fsPath;
  const picked = await vscode.window.showWorkspaceFolderPick({ placeHolder: "Which folder?" });
  return picked?.uri.scheme === "file" ? picked.uri.fsPath : undefined;
}

async function openAt(root, relative, line, column) {
  const full = engine.resolveInRoot(root, relative);
  if (!full) return;
  const position = new vscode.Position(Math.max(0, line - 1), Math.max(0, column - 1));
  await vscode.window.showTextDocument(vscode.Uri.file(full), { selection: new vscode.Range(position, position) });
}

async function searchWorkspace() {
  const root = await pickRoot();
  if (!root) return;
  if (!(await engineExists())) return void vscode.window.showErrorMessage(missingEngineMessage());

  const editor = vscode.window.activeTextEditor;
  const selected = editor && !editor.selection.isEmpty && editor.selection.isSingleLine ? editor.document.getText(editor.selection) : "";
  const pattern = await vscode.window.showInputBox({
    title: "Search Workspace (Nexora Engine)",
    prompt: "Text to find. Lower-case matches any case.",
    value: selected
  });
  if (!pattern) return;

  let result;
  try {
    result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: "Nexora Engine: searching…", cancellable: true },
      async (_progress, token) => engine.parseSearch(await runEngine(engine.searchArgs(root, pattern, SEARCH_MAX), token))
    );
  } catch (error) {
    return void vscode.window.showErrorMessage(`Nexora Engine: ${error.message}`);
  }
  if (result.matches.length === 0) {
    return void vscode.window.showInformationMessage(`No matches for "${pattern}" (${result.filesScanned} files searched).`);
  }

  const picked = await vscode.window.showQuickPick(
    result.matches.map((m) => ({ label: `${m.path}:${m.line}`, description: String(m.text ?? ""), match: m })),
    {
      title: `"${pattern}"`,
      placeHolder: result.truncated ? `First ${result.matches.length} matches — there are more` : `${result.matches.length} matches`,
      matchOnDescription: true
    }
  );
  if (picked) await openAt(root, picked.match.path, picked.match.line, picked.match.column);
}

async function findFile() {
  const root = await pickRoot();
  if (!root) return;
  if (!(await engineExists())) return void vscode.window.showErrorMessage(missingEngineMessage());

  const quickPick = vscode.window.createQuickPick();
  quickPick.title = "Find File (Nexora Engine)";
  quickPick.placeholder = "Type part of a file name or path";
  // The engine ranks; the editor's own filter would hide fuzzy matches.
  quickPick.matchOnDescription = false;

  let generation = 0;
  let timer;
  const refresh = (query) => {
    const mine = ++generation;
    quickPick.busy = true;
    runEngine(engine.filesArgs(root, query, FILES_MAX))
      .then((stdout) => {
        if (mine !== generation) return;
        const { files } = engine.parseFiles(stdout);
        quickPick.items = files.map((file) => ({ label: path.posix.basename(file), description: file, alwaysShow: true, file }));
      })
      .catch((error) => {
        if (mine === generation) quickPick.items = [{ label: "$(error) Nexora Engine failed", description: error.message, alwaysShow: true }];
      })
      .finally(() => {
        if (mine === generation) quickPick.busy = false;
      });
  };

  quickPick.onDidChangeValue((value) => {
    clearTimeout(timer);
    timer = setTimeout(() => refresh(value), 80);
  });
  quickPick.onDidAccept(async () => {
    const [item] = quickPick.selectedItems;
    quickPick.hide();
    if (item?.file) await openAt(root, item.file, 1, 1);
  });
  quickPick.onDidHide(() => {
    clearTimeout(timer);
    generation++;
    quickPick.dispose();
  });
  quickPick.show();
  refresh("");
}

async function showStatus() {
  if (!(await engineExists())) return void vscode.window.showErrorMessage(missingEngineMessage());
  try {
    const version = (await runEngine(["--version"])).trim();
    vscode.window.showInformationMessage(`${version} — ${enginePath()}`);
  } catch (error) {
    vscode.window.showErrorMessage(`Nexora Engine could not start: ${error.message}`);
  }
}

/**
 * Registers the engine as an MCP server for the Nexora Code agent, for this
 * workspace only. It is written to the workspace's own `.nexora/mcp.json`
 * because the server must be pinned to one folder (see lib/engine.js). Nexora
 * Code still asks the person to approve the server before it starts it.
 */
async function connectAgent() {
  if (!vscode.workspace.isTrusted) {
    return void vscode.window.showWarningMessage("Trust this folder first: Nexora Code ignores MCP servers defined in an untrusted workspace.");
  }
  const root = await pickRoot();
  if (!root) return;
  if (!(await engineExists())) return void vscode.window.showErrorMessage(missingEngineMessage());

  const configPath = path.join(root, ".nexora", "mcp.json");
  let existing;
  try {
    existing = await fs.readFile(configPath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") return void vscode.window.showErrorMessage(`Cannot read ${configPath}: ${error.message}`);
  }

  const merged = engine.mergeEngineServer(existing, enginePath(), root);
  if (!merged.ok) return void vscode.window.showErrorMessage(`Cannot update .nexora/mcp.json: ${merged.reason}.`);
  if (!merged.changed) {
    return void vscode.window.showInformationMessage("The Nexora Engine is already connected for this folder.");
  }

  const write = "Write .nexora/mcp.json";
  const choice = await vscode.window.showInformationMessage(
    "Give the Nexora Code agent fast code search in this folder?",
    {
      modal: true,
      detail: `This ${existing === undefined ? "creates" : "updates"} .nexora/mcp.json in this folder, registering the Nexora Engine as a read-only search server limited to this folder. The file holds paths from this computer, so keep it out of version control. Nexora Code will ask you to approve the server before starting it.`
    },
    write
  );
  if (choice !== write) return;

  try {
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, merged.text, "utf8");
  } catch (error) {
    return void vscode.window.showErrorMessage(`Cannot write ${configPath}: ${error.message}`);
  }

  const open = "Open Connect Tools";
  const next = await vscode.window.showInformationMessage("Written. Approve “nexora-engine” in Nexora Code to start using it.", open);
  if (next === open) {
    try {
      await vscode.commands.executeCommand("nexora.mcp.connect");
    } catch {
      vscode.window.showWarningMessage("Nexora Code is not available in this window.");
    }
  }
}

const AGENT_EXTENSION = "nexora-intelligence.nexora-code";
/** The open command VS Code registers for the agent's view container (`viewsContainers` id `nexora`). */
const OPEN_AGENT_COMMAND = "workbench.view.extension.nexora";
const REVEALED_KEY = "nexoraIde.agentPanelRevealed";

/**
 * Brings the Nexora Code panel forward the first time a folder (or an empty
 * window) is opened in Nexora IDE, so the agent is there without anyone
 * looking for it. Once per workspace: after that the editor restores whatever
 * the person left, including a panel they closed.
 */
async function revealAgentOnce(context) {
  if (vscode.env.appName !== "Nexora IDE") return;
  if (context.workspaceState.get(REVEALED_KEY)) return;
  if (!vscode.extensions.getExtension(AGENT_EXTENSION)) return;
  const wasEditing = Boolean(vscode.window.activeTextEditor);
  try {
    await vscode.commands.executeCommand(OPEN_AGENT_COMMAND);
    // Opening the panel takes the keyboard; give it back to a file that was already open.
    if (wasEditing) await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
    await context.workspaceState.update(REVEALED_KEY, true);
  } catch {
    // The agent is disabled or its panel is not registered yet: try again on the next launch.
  }
}

/** Nexora Code's agent manager: the runtime's registered agents, what is running, and what waits for approval. */
const AGENT_MANAGER_VIEW = "nexora.runtimeAgents";
const RUN_AGENT_COMMAND = "nexora.runtimeAgents.run";

/**
 * What the bundled Nexora Code declares, read from its manifest: the one
 * source that is right whether or not the extension has finished starting.
 * Its values are only ever compared against names written here.
 */
function agentDeclares() {
  const manifest = vscode.extensions.getExtension(AGENT_EXTENSION)?.packageJSON;
  if (!manifest || typeof manifest !== "object") return undefined;
  const contributes = manifest.contributes && typeof manifest.contributes === "object" ? manifest.contributes : {};
  const views = contributes.views && typeof contributes.views === "object" ? Object.values(contributes.views).flat() : [];
  const commands = Array.isArray(contributes.commands) ? contributes.commands : [];
  return {
    view: (id) => views.some((view) => view && view.id === id),
    command: (id) => commands.some((command) => command && command.command === id)
  };
}

const NO_AGENT = "Nexora Code is not installed, or is disabled in this window.";
const NO_MANAGER = "This build's Nexora Code has no runtime agents yet. The agent panel is open instead.";

/** Opens the agent manager, or the agent panel when the bundled Nexora Code is older than the manager. */
async function openAgentManager() {
  const agent = agentDeclares();
  if (!agent) return void vscode.window.showWarningMessage(NO_AGENT);
  try {
    if (agent.view(AGENT_MANAGER_VIEW)) {
      // Every contributed view gets a `<id>.focus` command from the editor itself.
      await vscode.commands.executeCommand(`${AGENT_MANAGER_VIEW}.focus`);
      return;
    }
    await vscode.commands.executeCommand(OPEN_AGENT_COMMAND);
    void vscode.window.showInformationMessage(NO_MANAGER);
  } catch {
    void vscode.window.showWarningMessage(NO_AGENT);
  }
}

/** Starts a runtime agent through Nexora Code, which asks on a card before anything runs. */
async function runRuntimeAgent() {
  const agent = agentDeclares();
  if (!agent) return void vscode.window.showWarningMessage(NO_AGENT);
  try {
    if (agent.command(RUN_AGENT_COMMAND)) {
      await vscode.commands.executeCommand(RUN_AGENT_COMMAND);
      return;
    }
    await vscode.commands.executeCommand(OPEN_AGENT_COMMAND);
    void vscode.window.showInformationMessage(NO_MANAGER);
  } catch {
    void vscode.window.showWarningMessage(NO_AGENT);
  }
}

function activate(context) {
  void revealAgentOnce(context);

  context.subscriptions.push(
    vscode.commands.registerCommand("nexoraIde.engine.search", searchWorkspace),
    vscode.commands.registerCommand("nexoraIde.engine.findFile", findFile),
    vscode.commands.registerCommand("nexoraIde.engine.connectAgent", connectAgent),
    vscode.commands.registerCommand("nexoraIde.engine.status", showStatus),
    vscode.commands.registerCommand("nexoraIde.agents.open", openAgentManager),
    vscode.commands.registerCommand("nexoraIde.agents.run", runRuntimeAgent)
  );

  // The agents entry point, where the bundled agent has a manager to open.
  if (vscode.env.appName === "Nexora IDE" && agentDeclares()?.view(AGENT_MANAGER_VIEW)) {
    const agents = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 51);
    agents.text = "$(hubot) Agents";
    agents.tooltip = "Runtime agents: what is running, and what is waiting for your approval";
    agents.command = "nexoraIde.agents.open";
    agents.show();
    context.subscriptions.push(agents);
  }

  // Only advertise the engine where it actually exists.
  engineExists().then((exists) => {
    if (!exists) return;
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
    item.text = "$(zap) Engine";
    item.tooltip = "Search this workspace with the Nexora Engine";
    item.command = "nexoraIde.engine.search";
    item.show();
    context.subscriptions.push(item);
  });
}

function deactivate() {}

module.exports = { activate, deactivate };
