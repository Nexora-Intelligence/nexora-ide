# shellcheck shell=bash
# Sourced first thing by build/osx/prepare_assets.sh, from the repository root.
#
# With a Developer ID certificate (CERTIFICATE_OSX_P12_DATA) it signs the app
# with the hardened runtime, has Apple notarize it, and staples the ticket, so
# a downloaded copy opens on a double-click. Without one it does nothing and
# the build falls back to an ad-hoc signature (nexora/adhoc_sign.sh).
#
# Notarization signs in with an App Store Connect API key
# (NOTARY_KEY_P8_BASE64 + NOTARY_KEY_ID + NOTARY_ISSUER_ID), or, failing that,
# an Apple ID with an app-specific password (CERTIFICATE_OSX_APPLE_ID,
# CERTIFICATE_OSX_TEAM_ID, CERTIFICATE_OSX_APP_PASSWORD).
#
# It replaces VSCodium's own signing block further down that file, which it
# switches off by unsetting CERTIFICATE_OSX_P12_DATA once it has finished.

NEXORA_SIGNED="no"

if [[ -z "${CERTIFICATE_OSX_P12_DATA}" ]]; then
  return 0
fi

if [[ "${CI_BUILD}" == "no" ]]; then
  RUNNER_TEMP="${TMPDIR}"
fi

NEXORA_APP="VSCode-darwin-${VSCODE_ARCH}/${APP_NAME}.app"
if [[ ! -d "${NEXORA_APP}" ]]; then
  echo "sign: app not found at ${NEXORA_APP}" >&2
  exit 1
fi

if [[ -n "${NOTARY_KEY_P8_BASE64}" ]]; then
  if [[ -z "${NOTARY_KEY_ID}" || -z "${NOTARY_ISSUER_ID}" ]]; then
    echo "sign: NOTARY_KEY_P8_BASE64 needs NOTARY_KEY_ID and NOTARY_ISSUER_ID" >&2
    exit 1
  fi
elif [[ -z "${CERTIFICATE_OSX_APPLE_ID}" || -z "${CERTIFICATE_OSX_TEAM_ID}" || -z "${CERTIFICATE_OSX_APP_PASSWORD}" ]]; then
  echo "sign: a certificate is configured but no way to notarize; set the NOTARY_KEY_* or CERTIFICATE_OSX_APPLE_* secrets" >&2
  exit 1
fi

# VS Code's build/darwin/sign.ts looks for exactly this keychain.
KEYCHAIN="${RUNNER_TEMP}/buildagent.keychain"
AGENT_TEMPDIRECTORY="${RUNNER_TEMP}"
NEXORA_KEYCHAINS_BEFORE="$( security list-keychains | xargs )"
NEXORA_NOTARY_KEY_FILE="${RUNNER_TEMP}/nexora-notary-key.p8"
NEXORA_P12_FILE="${RUNNER_TEMP}/nexora-developer-id.p12"

# Removes everything secret this script put on disk. Called when signing is
# finished (nexora/make_dmg.sh) and again on any exit, in case a step failed.
nexora_signing_cleanup() {
  rm -f "${NEXORA_NOTARY_KEY_FILE}" "${NEXORA_P12_FILE}"
  if [[ -f "${KEYCHAIN}" ]]; then
    security delete-keychain "${KEYCHAIN}" || true
    # shellcheck disable=SC2086
    security list-keychains -s ${NEXORA_KEYCHAINS_BEFORE} || true
  fi
}
trap nexora_signing_cleanup EXIT

# Submits a file to Apple's notary service and fails unless it is accepted.
nexora_notarize() { # <file>
  local result id status
  echo "+ notarizing $1"
  if [[ -n "${NOTARY_KEY_P8_BASE64}" ]]; then
    result="$( xcrun notarytool submit "$1" --key "${NEXORA_NOTARY_KEY_FILE}" --key-id "${NOTARY_KEY_ID}" --issuer "${NOTARY_ISSUER_ID}" --wait --timeout 60m --output-format json )" || true
  else
    result="$( xcrun notarytool submit "$1" --apple-id "${CERTIFICATE_OSX_APPLE_ID}" --team-id "${CERTIFICATE_OSX_TEAM_ID}" --password "${CERTIFICATE_OSX_APP_PASSWORD}" --wait --timeout 60m --output-format json )" || true
  fi
  id="$( jq -r '.id // empty' <<< "${result}" 2>/dev/null || true )"
  status="$( jq -r '.status // empty' <<< "${result}" 2>/dev/null || true )"
  echo "notary: ${status:-no answer} ${id}"
  if [[ "${status}" != "Accepted" ]]; then
    # Apple's log says which file inside was refused, and why.
    if [[ -n "${id}" ]]; then
      if [[ -n "${NOTARY_KEY_P8_BASE64}" ]]; then
        xcrun notarytool log "${id}" --key "${NEXORA_NOTARY_KEY_FILE}" --key-id "${NOTARY_KEY_ID}" --issuer "${NOTARY_ISSUER_ID}" || true
      else
        xcrun notarytool log "${id}" --apple-id "${CERTIFICATE_OSX_APPLE_ID}" --team-id "${CERTIFICATE_OSX_TEAM_ID}" --password "${CERTIFICATE_OSX_APP_PASSWORD}" || true
      fi
    fi
    echo "sign: Apple did not accept $1" >&2
    exit 1
  fi
}

rm -f "${KEYCHAIN}"

{ set +x; } 2>/dev/null
echo "${CERTIFICATE_OSX_P12_DATA}" | base64 --decode > "${NEXORA_P12_FILE}"
if [[ -n "${NOTARY_KEY_P8_BASE64}" ]]; then
  echo "${NOTARY_KEY_P8_BASE64}" | base64 --decode > "${NEXORA_NOTARY_KEY_FILE}"
  chmod 600 "${NEXORA_NOTARY_KEY_FILE}"
fi

echo "+ create temporary keychain"
security create-keychain -p pwd "${KEYCHAIN}"
security set-keychain-settings -lut 21600 "${KEYCHAIN}"
security unlock-keychain -p pwd "${KEYCHAIN}"
# shellcheck disable=SC2086
security list-keychains -s ${NEXORA_KEYCHAINS_BEFORE} "${KEYCHAIN}"

echo "+ import certificate to keychain"
security import "${NEXORA_P12_FILE}" -k "${KEYCHAIN}" -P "${CERTIFICATE_OSX_P12_PASSWORD}" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k pwd "${KEYCHAIN}" > /dev/null
rm -f "${NEXORA_P12_FILE}"

CODESIGN_IDENTITY="$( security find-identity -v -p codesigning "${KEYCHAIN}" | grep -oEi "([0-9A-F]{40})" | head -n 1 )"
if [[ -z "${CODESIGN_IDENTITY}" ]]; then
  echo "sign: the certificate holds no usable signing identity (is its private key in the .p12?)" >&2
  exit 1
fi
security find-identity -v -p codesigning "${KEYCHAIN}" | grep -oE '"[^"]+"' | head -n 1

echo "+ signing"
export CODESIGN_IDENTITY AGENT_TEMPDIRECTORY

# The engine is not part of VS Code, so nothing upstream is known to sign it.
# Apple refuses to notarize an app holding any executable without a Developer
# ID signature and the hardened runtime, so it is signed here explicitly.
NEXORA_ENGINE_BIN="${NEXORA_APP}/Contents/Resources/app/bin/nexora-engine"
if [[ -f "${NEXORA_ENGINE_BIN}" ]]; then
  codesign --force --sign "${CODESIGN_IDENTITY}" --timestamp --options runtime --keychain "${KEYCHAIN}" "${NEXORA_ENGINE_BIN}"
fi

DEBUG="electron-osx-sign*" node vscode/build/darwin/sign.ts "$( pwd )"

codesign --verify --deep --strict --verbose=2 "${NEXORA_APP}"

NEXORA_NOTARY_ZIP="${RUNNER_TEMP}/nexora-ide-notarize-${VSCODE_ARCH}.zip"
ditto -c -k --keepParent "${NEXORA_APP}" "${NEXORA_NOTARY_ZIP}"
nexora_notarize "${NEXORA_NOTARY_ZIP}"
rm -f "${NEXORA_NOTARY_ZIP}"

echo "+ attach staple"
xcrun stapler staple "${NEXORA_APP}"
xcrun stapler validate "${NEXORA_APP}"
# What Gatekeeper will say to someone who downloaded it. Informational here:
# some CI images have assessments switched off.
spctl --assess --type execute -vv "${NEXORA_APP}" || true

mkdir -p assets
echo "Signed with Developer ID and notarized by Apple." > "assets/notarized-${VSCODE_ARCH}.txt"

NEXORA_SIGNED="yes"
# Keeps VSCodium's own signing, DMG and clean-up blocks from running a second time.
unset CERTIFICATE_OSX_P12_DATA
