// Pure helpers for talking to nexora-engine. No `vscode` in here, so node can test it directly.
"use strict";

const path = require("node:path");

/** The name the engine is registered under in a Nexora Code MCP config. */
const ENGINE_SERVER_NAME = "nexora-engine";

/** Where a Nexora IDE build keeps the engine: <appRoot>/bin (see nexora/build_engine.sh). */
function defaultEnginePath(appRoot, platform) {
  return path.join(appRoot, "bin", platform === "win32" ? "nexora-engine.exe" : "nexora-engine");
}

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Adds (or updates) the engine in the text of a Nexora Code MCP config file
 * (`.nexora/mcp.json`). Understands the shapes Nexora Code reads: `mcpServers`,
 * `servers`, and `mcp.servers`. Everything else in the file is kept.
 *
 * The server is pinned to one workspace with `--root`: Nexora Code starts MCP
 * servers in the home folder and does not tell them which folder is open.
 *
 * Returns `{ ok: true, text, replaced, changed }` or `{ ok: false, reason }`.
 */
function mergeEngineServer(existingText, command, root) {
  let doc = {};
  if (existingText !== undefined && existingText.trim() !== "") {
    try {
      doc = JSON.parse(existingText);
    } catch {
      return { ok: false, reason: "the file is not plain JSON (it may have comments); add the server by hand" };
    }
    if (!isRecord(doc)) return { ok: false, reason: "the file does not hold a JSON object" };
  }

  let block;
  if (isRecord(doc.mcpServers)) block = doc.mcpServers;
  else if (isRecord(doc.servers)) block = doc.servers;
  else if (isRecord(doc.mcp) && isRecord(doc.mcp.servers)) block = doc.mcp.servers;
  else if (doc.mcpServers !== undefined) return { ok: false, reason: '"mcpServers" is not an object' };
  else {
    block = {};
    doc.mcpServers = block;
  }

  const entry = { command, args: ["mcp", "--root", root] };
  const had = Object.prototype.hasOwnProperty.call(block, ENGINE_SERVER_NAME);
  const before = had ? JSON.stringify(block[ENGINE_SERVER_NAME]) : undefined;
  block[ENGINE_SERVER_NAME] = entry;
  return {
    ok: true,
    text: `${JSON.stringify(doc, null, 2)}\n`,
    replaced: had,
    changed: before !== JSON.stringify(entry)
  };
}

/** Lower-case patterns match any case; a pattern with a capital is taken literally (as ripgrep's smart case). */
function smartIgnoreCase(pattern) {
  return pattern === pattern.toLowerCase();
}

/** `--` keeps a pattern that starts with a dash from being read as an option. */
function searchArgs(root, pattern, max) {
  const args = ["search", "--root", root, "--max", String(max), "--json"];
  if (smartIgnoreCase(pattern)) args.push("-i");
  args.push("--", pattern);
  return args;
}

function filesArgs(root, query, max) {
  return ["files", "--root", root, "--max", String(max), "--json", "--", query];
}

/** Parses `nexora-engine search --json`, dropping anything that is not a well-formed match. */
function parseSearch(stdout) {
  const data = JSON.parse(stdout);
  const matches = (Array.isArray(data.matches) ? data.matches : []).filter(
    (m) => isRecord(m) && typeof m.path === "string" && Number.isInteger(m.line) && m.line >= 1 && Number.isInteger(m.column) && m.column >= 1
  );
  return { matches, truncated: data.truncated === true, filesScanned: Number(data.filesScanned) || 0 };
}

/** Parses `nexora-engine files --json`. */
function parseFiles(stdout) {
  const data = JSON.parse(stdout);
  const files = (Array.isArray(data.files) ? data.files : []).filter((f) => isRecord(f) && typeof f.path === "string").map((f) => f.path);
  return { files, truncated: data.truncated === true };
}

/**
 * A workspace-relative path from the engine, as an absolute path — or
 * undefined if it would land outside the root. The engine already confines
 * itself; this is the editor not trusting a path it is about to open.
 */
function resolveInRoot(root, relative) {
  const full = path.resolve(root, relative);
  const rel = path.relative(root, full);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return full;
}

module.exports = {
  ENGINE_SERVER_NAME,
  defaultEnginePath,
  mergeEngineServer,
  smartIgnoreCase,
  searchArgs,
  filesArgs,
  parseSearch,
  parseFiles,
  resolveInRoot
};
