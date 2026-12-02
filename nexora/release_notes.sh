#!/usr/bin/env bash
# Prints the notes for a GitHub Release. Run from the repository root with
# VERSION set and the release files in ./release.
set -euo pipefail

VSCODE_TAG="$( jq -r '.tag' upstream/stable.json )"
NEXORA_CODE="$( jq -r '.[] | select(.name == "nexora-code") | .version' nexora/extensions/builtin.json )"
ENGINE="$( sed -n 's/^version = "\(.*\)"/\1/p' engine/Cargo.toml | head -1 )"

cat <<EOF
Nexora IDE ${VERSION}: a code editor built on the open-source core of VS Code ${VSCODE_TAG}, with the Nexora Code agent built in.

| Included | Version |
| --- | --- |
| VS Code core | ${VSCODE_TAG} |
| Nexora Code (built-in agent) | ${NEXORA_CODE} |
| Nexora Engine (native search) | ${ENGINE} |

## Download

EOF

[[ -f release/Nexora-IDE-darwin-arm64.dmg ]] && echo "- **Mac with Apple silicon (M1 or newer):** \`Nexora-IDE-darwin-arm64.dmg\`"
[[ -f release/Nexora-IDE-darwin-x64.dmg ]] && echo "- **Mac with Intel:** \`Nexora-IDE-darwin-x64.dmg\`"

cat <<'EOF'

Open the disk image and drag Nexora IDE to Applications. The `.zip` files hold the same app.
EOF

if [[ "${NOTARIZED:-no}" == "yes" ]]; then
  cat <<'EOF'

Signed with a Developer ID and notarized by Apple, so it opens like any other downloaded app.
EOF
else
  cat <<'EOF'

## First launch on macOS

This build is not yet notarized by Apple, so macOS will not open it on a double-click the first time. Open **System Settings → Privacy & Security**, scroll to the message about Nexora IDE, and choose **Open Anyway**.
EOF
fi

cat <<'EOF'

## Verifying a download

`SHA256SUMS.txt` lists the SHA-256 of every file in this release. Each file also carries signed build provenance, which proves it was built by this repository's workflow from the tagged commit:

```
gh attestation verify Nexora-IDE-darwin-arm64.dmg --repo Nexora-Intelligence/nexora-ide
```
EOF
