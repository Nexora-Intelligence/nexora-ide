"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const engine = require("../lib/engine");

const COMMAND = "/Applications/Nexora IDE.app/Contents/Resources/app/bin/nexora-engine";
const ROOT = "/Users/me/project";
const ENTRY = { command: COMMAND, args: ["mcp", "--root", ROOT] };

test("the engine lives in <appRoot>/bin", () => {
  assert.equal(engine.defaultEnginePath("/app", "darwin"), path.join("/app", "bin", "nexora-engine"));
  assert.equal(engine.defaultEnginePath("/app", "win32"), path.join("/app", "bin", "nexora-engine.exe"));
});

test("merging into a missing or empty file creates mcpServers", () => {
  for (const existing of [undefined, "", "  \n"]) {
    const merged = engine.mergeEngineServer(existing, COMMAND, ROOT);
    assert.equal(merged.ok, true);
    assert.equal(merged.replaced, false);
    assert.equal(merged.changed, true);
    assert.deepEqual(JSON.parse(merged.text), { mcpServers: { "nexora-engine": ENTRY } });
    assert.ok(merged.text.endsWith("\n"));
  }
});

test("merging keeps other servers and other keys", () => {
  const existing = JSON.stringify({ note: "mine", mcpServers: { github: { command: "npx", args: ["-y", "gh-mcp"] } } });
  const merged = engine.mergeEngineServer(existing, COMMAND, ROOT);
  assert.deepEqual(JSON.parse(merged.text), {
    note: "mine",
    mcpServers: { github: { command: "npx", args: ["-y", "gh-mcp"] }, "nexora-engine": ENTRY }
  });
});

test("merging uses whichever block shape the file already has", () => {
  const servers = engine.mergeEngineServer(JSON.stringify({ servers: { a: { command: "a" } } }), COMMAND, ROOT);
  assert.deepEqual(Object.keys(JSON.parse(servers.text)), ["servers"]);
  assert.deepEqual(JSON.parse(servers.text).servers["nexora-engine"], ENTRY);

  const nested = engine.mergeEngineServer(JSON.stringify({ mcp: { servers: {} } }), COMMAND, ROOT);
  assert.deepEqual(JSON.parse(nested.text), { mcp: { servers: { "nexora-engine": ENTRY } } });
});

test("merging again changes nothing; a moved app or folder replaces the entry", () => {
  const first = engine.mergeEngineServer(undefined, COMMAND, ROOT);
  const again = engine.mergeEngineServer(first.text, COMMAND, ROOT);
  assert.equal(again.replaced, true);
  assert.equal(again.changed, false);
  assert.equal(again.text, first.text);

  const moved = engine.mergeEngineServer(first.text, "/elsewhere/nexora-engine", ROOT);
  assert.equal(moved.changed, true);
  assert.equal(JSON.parse(moved.text).mcpServers["nexora-engine"].command, "/elsewhere/nexora-engine");
});

test("merging refuses files it cannot safely rewrite", () => {
  assert.match(engine.mergeEngineServer('{ // comment\n "mcpServers": {} }', COMMAND, ROOT).reason, /not plain JSON/);
  assert.match(engine.mergeEngineServer("[]", COMMAND, ROOT).reason, /JSON object/);
  assert.match(engine.mergeEngineServer('{"mcpServers": []}', COMMAND, ROOT).reason, /not an object/);
});

test("search arguments: smart case, and the pattern can never be read as an option", () => {
  assert.deepEqual(engine.searchArgs(ROOT, "todo", 200), ["search", "--root", ROOT, "--max", "200", "--json", "-i", "--", "todo"]);
  assert.deepEqual(engine.searchArgs(ROOT, "TODO", 5), ["search", "--root", ROOT, "--max", "5", "--json", "--", "TODO"]);
  assert.deepEqual(engine.searchArgs(ROOT, "--root", 5).slice(-2), ["--", "--root"]);
  assert.deepEqual(engine.filesArgs(ROOT, "-x", 50), ["files", "--root", ROOT, "--max", "50", "--json", "--", "-x"]);
});

test("search output is validated before it is used", () => {
  const parsed = engine.parseSearch(
    JSON.stringify({
      matches: [
        { path: "src/a.ts", line: 3, column: 7, text: "hit" },
        { path: 42, line: 1, column: 1 },
        { path: "src/b.ts", line: 0, column: 1 },
        "junk"
      ],
      truncated: true,
      filesScanned: 12
    })
  );
  assert.deepEqual(parsed, { matches: [{ path: "src/a.ts", line: 3, column: 7, text: "hit" }], truncated: true, filesScanned: 12 });
  assert.deepEqual(engine.parseSearch("{}"), { matches: [], truncated: false, filesScanned: 0 });
  assert.throws(() => engine.parseSearch("not json"));
  assert.deepEqual(engine.parseFiles(JSON.stringify({ files: [{ path: "a" }, { nope: 1 }], truncated: false })), { files: ["a"], truncated: false });
});

test("a path from the engine is only opened inside the root", () => {
  assert.equal(engine.resolveInRoot(ROOT, "src/a.ts"), path.join(ROOT, "src/a.ts"));
  assert.equal(engine.resolveInRoot(ROOT, "../other/a.ts"), undefined);
  assert.equal(engine.resolveInRoot(ROOT, "/etc/passwd"), undefined);
  assert.equal(engine.resolveInRoot(ROOT, "src/../../x"), undefined);
  assert.equal(engine.resolveInRoot(ROOT, ""), undefined);
});
