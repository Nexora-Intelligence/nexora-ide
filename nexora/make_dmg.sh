# shellcheck shell=bash
# Sourced by build/osx/prepare_assets.sh from the repository root. Builds a
# plain drag-to-Applications disk image with hdiutil. When the app was signed
# with a Developer ID (nexora/sign_and_notarize.sh), the image is signed,
# notarized and stapled too, so it is trusted before the app is even copied out.

NEXORA_DMG_APP="${NEXORA_DMG_APP:-VSCode-darwin-${VSCODE_ARCH}/${APP_NAME}.app}"
NEXORA_DMG_OUT="${NEXORA_DMG_OUT:-assets/${APP_NAME_LC}.${VSCODE_ARCH}.${RELEASE_VERSION}.dmg}"

if [[ ! -d "${NEXORA_DMG_APP}" ]]; then
  echo "make_dmg: app not found at ${NEXORA_DMG_APP}" >&2
  exit 1
fi

NEXORA_DMG_STAGE="$( mktemp -d )"
# ditto keeps symlinks, extended attributes and the code signature intact
ditto "${NEXORA_DMG_APP}" "${NEXORA_DMG_STAGE}/$( basename "${NEXORA_DMG_APP}" )"
ln -s /Applications "${NEXORA_DMG_STAGE}/Applications"

mkdir -p "$( dirname "${NEXORA_DMG_OUT}" )"

# hdiutil intermittently fails with "Resource busy" on CI runners
for NEXORA_DMG_TRY in 1 2 3 4; do
  if hdiutil create -volname "${APP_NAME}" -srcfolder "${NEXORA_DMG_STAGE}" -fs HFS+ -format UDZO -ov "${NEXORA_DMG_OUT}"; then
    break
  fi
  if [[ "${NEXORA_DMG_TRY}" == "4" ]]; then
    rm -rf "${NEXORA_DMG_STAGE}"
    echo "make_dmg: hdiutil failed four times" >&2
    exit 1
  fi
  sleep $(( NEXORA_DMG_TRY * 5 ))
done

rm -rf "${NEXORA_DMG_STAGE}"

if [[ "${NEXORA_SIGNED}" == "yes" ]]; then
  echo "+ signing ${NEXORA_DMG_OUT}"
  codesign --force --sign "${CODESIGN_IDENTITY}" --timestamp --keychain "${KEYCHAIN}" "${NEXORA_DMG_OUT}"
  nexora_notarize "${NEXORA_DMG_OUT}"
  xcrun stapler staple "${NEXORA_DMG_OUT}"
  xcrun stapler validate "${NEXORA_DMG_OUT}"
  nexora_signing_cleanup
fi

echo "make_dmg: wrote ${NEXORA_DMG_OUT}"
