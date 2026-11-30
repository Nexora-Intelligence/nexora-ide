# shellcheck shell=bash
# Sourced by build/osx/prepare_assets.sh when no Developer ID certificate is
# configured. Apple Silicon refuses to run code with a broken signature, and
# packaging (renaming the app, adding the engine) invalidates the one Electron
# ships with, so the bundle is re-sealed with an ad-hoc signature. This is NOT
# a substitute for Developer ID signing + notarization: a downloaded build
# still needs `xattr -cr "Nexora IDE.app"` before Gatekeeper lets it open.

for NEXORA_APP in "VSCode-darwin-${VSCODE_ARCH}"/*.app; do
  echo "+ ad-hoc signing ${NEXORA_APP}"
  if codesign --force --deep --sign - "${NEXORA_APP}"; then
    codesign --verify --deep --strict "${NEXORA_APP}" || echo "warning: ad-hoc signature did not verify for ${NEXORA_APP}" >&2
  else
    echo "warning: ad-hoc signing failed for ${NEXORA_APP}; shipping it as packaged" >&2
  fi
done
