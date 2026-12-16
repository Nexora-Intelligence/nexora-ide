# Nexora IDE

Nexora IDE is a code editor built on the open-source core of VS Code, with the
Nexora Code agent built in and a native Rust engine for fast codebase search.
It is made the same way as Cursor, Antigravity and Kiro: take VS Code's MIT
source, change it, and ship it under your own name.

## How it is built

This repository does not contain VS Code's source. It contains a recipe:

1. `upstream/stable.json` pins one VS Code release (tag + commit).
2. `get_repo.sh` fetches that commit from `microsoft/vscode`.
3. `prepare_vscode.sh` applies the patch set in `patches/` and the Nexora
   identity in `nexora/product.json`.
4. `build.sh` compiles and packages the app, adds the built-in Nexora
   extensions, and builds the Rust engine into it.

The recipe is a fork of [VSCodium](https://github.com/VSCodium/vscodium), whose
patches remove Microsoft branding, telemetry and Copilot, and point the
extension store at [Open VSX](https://open-vsx.org). Starting there means a new
VS Code release is taken by merging VSCodium, not by re-porting patches by hand.

## What Nexora adds

| Path | What it is |
| --- | --- |
| `nexora/product.json` | Name, bundle identifier, data folders, URL scheme, Windows IDs |
| `nexora/icons/` | Icon source (`nexora-ide.svg`) and `make_icons.sh`, which regenerates every platform icon |
| `nexora/extensions/builtin.json` | Extensions shipped built in, pinned by version and SHA-256 (Nexora Code) |
| `nexora/extensions/nexora-ide/` | The IDE's own built-in extension: engine search commands and the agent bridge |
| `engine/` | `nexora-engine`, the Rust engine (CLI + MCP server) |
| `patches/user/` | Nexora's own source patches, applied after VSCodium's (the agent opens in the right-hand side bar) |
| `nexora/*.sh` | Build hooks called from the VSCodium scripts |
| `.github/workflows/` | `build-macos.yml` (the app) and `checks.yml` (engine, extension, scripts) |

Everything else is VSCodium's, changed in as few places as possible so that
merges from upstream stay small. `git diff upstream/master -- '*.sh'` shows
every change to their scripts.

## The engine

`nexora-engine` is a single Rust binary shipped at `<app>/bin/nexora-engine`:

```
nexora-engine search <pattern> [--root DIR] [--path SUBPATH] [--regex] [-i] [--max N] [--json]
nexora-engine files  [query]   [--root DIR] [--path SUBPATH] [--max N] [--json]
nexora-engine mcp     --root DIR
```

It walks the workspace in parallel, honours `.gitignore`, skips hidden and
binary files, never follows symlinks, and refuses any path outside `--root`.

## The agent panel

Nexora Code lives in the right-hand (secondary) side bar, with its chat taking
the panel and its other sections collapsed underneath. Three pieces make that
the starting layout:

- `patches/user/00-nexora-agent-in-secondary-sidebar.patch` registers the
  extension's view container in the secondary side bar, whatever its manifest
  says, so the placement survives extension updates.
- `primaryView` in `nexora/extensions/builtin.json` makes the bundling step
  mark every other view of the extension as collapsed.
- The built-in `nexora-ide` extension brings the panel forward the first time
  a folder is opened. After that the editor restores what the person left.

## GitHub sign-in

Signing in to GitHub from the editor uses the device flow (a code typed at
github.com/login/device), as in VSCodium. The request is made as the
**Nexora IDE** GitHub OAuth app, so the consent page names Nexora IDE:
`patches/user/01-nexora-github-oauth-app.patch` replaces VS Code's client ID
in the built-in `github-authentication` extension, and `nexora/verify_app.sh`
fails a build that still carries VS Code's. The app is registered on GitHub with device flow enabled; a
client ID is not a secret. GitHub Enterprise Server does not know this app, so sign-in there
falls back to a personal access token.

### The agent manager

Nexora Code's **Runtime Agents** view is the agent manager: the agents
registered on the Nexora runtime, what is running, and what is waiting for a
person's approval. Nexora IDE gives it two ways in of its own: an **Agents**
entry in the status bar, and **Nexora IDE: Open Agent Manager** and
**Nexora IDE: Run a Runtime Agent…** in the command palette. Both hand over
to Nexora Code, which asks on a card before anything starts and before any
decision is sent.

They depend on the bundled Nexora Code. The built-in extension reads what the
bundled version declares: with one that has no Runtime Agents view (1.18.0
and earlier), the status bar entry is not shown and the two commands open the
agent panel and say why. Nothing here needs changing when the pin in
`nexora/extensions/builtin.json` moves to a version that has the view.

In the editor, the command palette has **Nexora IDE: Search Workspace (Engine)**
and **Nexora IDE: Find File (Engine)**. **Nexora IDE: Connect Engine to the
Nexora Code Agent** registers the engine as an MCP server for the agent by
writing `.nexora/mcp.json` in the open folder; Nexora Code then asks for
approval before starting it. The registration is per folder because Nexora Code
starts MCP servers in the home folder and does not tell them which folder is
open, so the server has to be pinned with `--root`.

```
cd engine && cargo test
cd nexora/extensions/nexora-ide && npm test    # uses engine/target/debug if built
```

## Building and releasing

Builds run on GitHub Actions: **Actions → Build - macOS → Run workflow**, or

```
gh workflow run build-macos.yml -f archs=both -f publish=true
```

Each architecture takes 10 to 20 minutes. Without `publish` the app is only an
artifact on the run. With it, the build becomes a GitHub Release holding

```
Nexora-IDE-darwin-arm64.dmg   Nexora-IDE-darwin-arm64.zip
Nexora-IDE-darwin-x64.dmg     Nexora-IDE-darwin-x64.zip     SHA256SUMS.txt
```

The names never change, so `releases/latest/download/<name>` always serves the
newest release. The download buttons on nexoracode.ai and nexoraintelligence.io
link there; publishing a release is all it takes to update them.

Before anything is published, each built app is opened on a Mac of its own
architecture and checked (`nexora/smoke_app.mjs`, the **Smoke - macOS**
workflow): it has to start, draw its workbench, run the Nexora IDE extension,
and show the Runtime Agents view when the Agents item is clicked. A build
that does not is not released; the run keeps a screenshot and the app's log.
The same check can be run by hand on an earlier build:

```
gh workflow run smoke-macos.yml -f run_id=<the build run's id> -f archs=arm64
```

`dev/build.sh` runs the same steps locally on a machine with roughly 30 GB of
free disk.

Only a run on `main` can publish. Every published file gets signed build
provenance, so a download can be checked against this repository:

```
gh attestation verify Nexora-IDE-darwin-arm64.dmg --repo Nexora-Intelligence/nexora-ide
```

### Signing and notarization

The build signs with a Developer ID certificate, has Apple notarize the app and
its disk image, and staples the tickets (`nexora/sign_and_notarize.sh`), so a
download opens on a double-click. The credentials are secrets of the GitHub
environment `release`, which only the `main` branch may use:

| Secret | What it is |
| --- | --- |
| `CERTIFICATE_OSX_P12_DATA` | The Developer ID Application certificate with its private key, as a base64 `.p12` |
| `CERTIFICATE_OSX_P12_PASSWORD` | The password of that `.p12` |
| `NOTARY_KEY_P8_BASE64` | An App Store Connect API key (`AuthKey_….p8`), base64 |
| `NOTARY_KEY_ID`, `NOTARY_ISSUER_ID` | That key's ID and the team's issuer ID |

Only the Apple account holder can create a Developer ID certificate, in the
developer portal; an API key cannot. Without the certificate secret the build
still works: the app is ad-hoc signed and not notarized, and a person who
downloads it has to choose **System Settings → Privacy & Security → Open
Anyway** the first time. The release notes say which kind a release is.

## Taking a new VS Code release

```
git fetch upstream
git merge upstream/master
```

Resolve conflicts in favour of the Nexora values, keep the deleted VSCodium
files deleted (`docs/`, `stores/`, their workflows), then run the macOS build.
To change which Nexora Code version ships, edit `nexora/extensions/builtin.json`
(`checks.yml` verifies the checksum).

## Not done yet

- **Updates.** Auto-update is off: `nexora/apply_product.sh` removes the update
  feed unless `NEXORA_UPDATE_URL` and `NEXORA_DOWNLOAD_URL` are set, so the app
  can never be offered a VSCodium build as an update. A Nexora feed is needed.
  The bundled Nexora Code is the exception: `nexora/product.json` lists it
  under `builtInExtensionsEnabledWithAutoUpdates`, so an installed Nexora IDE
  takes its newer versions from Open VSX. Without that entry a stable build
  refuses every update of a built-in extension, and a published fix would
  wait for the next IDE release. `nexora/verify_app.sh` checks the entry.
- **Linux and Windows.** The scripts carry the Nexora identity for both, but
  only macOS has a workflow and has been built.
- **File-type icons.** The document icons macOS shows for source files
  (`src/stable/resources/darwin/*.icns` other than `code.icns`) are still
  VSCodium's.
- **Remote and tunnels.** Remote server builds and the tunnel CLI are switched
  off in the workflow.
- **Microsoft-only extensions.** As with every VS Code fork, extensions licensed
  for Microsoft's builds only (Pylance, C# Dev Kit, Remote-SSH) cannot be
  installed; Open VSX has open alternatives for most.

## Licence

MIT, as are VS Code's source and VSCodium. See [LICENSE](LICENSE). Nexora Code
is a separate product under its own licence.
