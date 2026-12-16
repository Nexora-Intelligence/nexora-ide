#!/usr/bin/env bash
# Run from the repository root after build.sh. Fails the build if the packaged
# macOS app is not actually Nexora IDE: wrong identity, a missing built-in
# extension, a missing or broken engine, or an inherited update feed.
set -euo pipefail

APP="VSCode-darwin-${VSCODE_ARCH}/Nexora IDE.app"
RES="${APP}/Contents/Resources/app"

fail() {
  echo "verify_app: $1" >&2
  exit 1
}

[[ -d "${APP}" ]] || fail "app not found at ${APP} (found: $( ls "VSCode-darwin-${VSCODE_ARCH}" 2>/dev/null | tr '\n' ' ' ))"

PRODUCT="${RES}/product.json"
[[ "$( jq -r '.nameLong' "${PRODUCT}" )" == "Nexora IDE" ]] || fail "product.json nameLong is not Nexora IDE"
[[ "$( jq -r '.applicationName' "${PRODUCT}" )" == "nexora-ide" ]] || fail "product.json applicationName is not nexora-ide"
[[ "$( jq -r '.dataFolderName' "${PRODUCT}" )" == ".nexora-ide" ]] || fail "product.json dataFolderName is not .nexora-ide"
[[ "$( jq -r '.extensionsGallery.serviceUrl' "${PRODUCT}" )" == "https://open-vsx.org/vscode/gallery" ]] || fail "extension gallery is not Open VSX"
[[ "$( jq -r '.updateUrl // ""' "${PRODUCT}" )" != *VSCodium* ]] || fail "product.json still points at VSCodium's update feed"

BUNDLE_ID="$( /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${APP}/Contents/Info.plist" )"
[[ "${BUNDLE_ID}" == "ai.nexoracode.ide" ]] || fail "bundle identifier is ${BUNDLE_ID}"

while IFS=$'\t' read -r NAME ID VERSION PRIMARY_VIEW; do
  MANIFEST="${RES}/extensions/${NAME}/package.json"
  [[ -f "${MANIFEST}" ]] || fail "built-in extension ${ID} is missing"
  FOUND="$( jq -r '"\(.publisher).\(.name)@\(.version)"' "${MANIFEST}" )"
  [[ "${FOUND}" == "${ID}@${VERSION}" ]] || fail "built-in extension ${NAME} is ${FOUND}, expected ${ID}@${VERSION}"
  # A bundled extension that the product does not list here is frozen at the
  # bundled version: a stable build refuses every update of a built-in one, so
  # a fix published to Open VSX would never reach an installed Nexora IDE.
  jq -e --arg id "${ID}" '.builtInExtensionsEnabledWithAutoUpdates // [] | map(ascii_downcase) | index($id | ascii_downcase) != null' "${PRODUCT}" > /dev/null \
    || fail "built-in extension ${ID} cannot take updates: it is not in product.json builtInExtensionsEnabledWithAutoUpdates"
  echo "built-in: ${FOUND}"
  if [[ -n "${PRIMARY_VIEW}" ]]; then
    OPEN_VIEWS="$( jq -r '[.contributes.views[]?[]? | select(.visibility != "collapsed") | .id] | join(",")' "${MANIFEST}" )"
    [[ "${OPEN_VIEWS}" == "${PRIMARY_VIEW}" ]] || fail "${NAME} should open with only ${PRIMARY_VIEW} expanded, found: ${OPEN_VIEWS}"
    echo "primary view: ${PRIMARY_VIEW}"
  fi
done < <( jq -r '.[] | [.name, .id, .version, (.primaryView // "")] | @tsv' nexora/extensions/builtin.json )

[[ -f "${RES}/extensions/nexora-ide/extension.js" ]] || fail "the Nexora IDE extension is missing"
[[ ! -e "${RES}/extensions/nexora-ide/test" ]] || fail "extension tests were shipped"

# patches/user/00-nexora-agent-in-secondary-sidebar.patch made it into the workbench
grep -rqF 'nexora-intelligence.nexora-code' "${RES}/out/vs/workbench" || fail "the workbench does not carry the agent side bar patch"
echo "agent side bar patch: present"

# patches/user/01-nexora-github-oauth-app.patch: GitHub sign-in runs as the
# "Nexora IDE" OAuth app. With VS Code's client ID the consent page asks the
# person to authorize Visual Studio Code.
GITHUB_AUTH="${RES}/extensions/github-authentication/dist"
grep -rqF 'Ov23likn0tPzlwpMRQ2F' "${GITHUB_AUTH}" || fail "GitHub sign-in does not carry the Nexora IDE OAuth app's client ID"
! grep -rqF '01ab8ac9400c4e429b23' "${GITHUB_AUTH}" || fail "GitHub sign-in still carries VS Code's client ID"
echo "GitHub sign-in: Nexora IDE OAuth app"

ENGINE="${RES}/bin/nexora-engine"
[[ -x "${ENGINE}" ]] || fail "engine binary is missing"
file "${ENGINE}"
if [[ "$( uname -m )" == "${VSCODE_ARCH/x64/x86_64}" ]]; then
  "${ENGINE}" --version
  HITS="$( "${ENGINE}" search "Nexora IDE" --root "${RES}" --path product.json --json | jq '.matches | length' )"
  [[ "${HITS}" -ge 1 ]] || fail "engine search returned no matches"
  echo "engine search ok (${HITS} matches)"
fi

echo "verify_app: ${APP} looks right"
