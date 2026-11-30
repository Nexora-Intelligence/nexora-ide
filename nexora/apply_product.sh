# shellcheck shell=bash
# Sourced by prepare_vscode.sh from inside ./vscode, right after VSCodium's
# product.json has been assembled. Lays the Nexora IDE identity on top.

if [[ "${VSCODE_QUALITY}" != "stable" ]]; then
  echo "Nexora IDE only defines a stable identity (nexora/product.json); VSCODE_QUALITY=${VSCODE_QUALITY} is not supported yet" >&2
  exit 1
fi

jsonTmp=$( jq -s '.[0] * .[1]' product.json ../nexora/product.json )
echo "${jsonTmp}" > product.json && unset jsonTmp

# Never inherit VSCodium's update feed: it would offer VSCodium builds as
# "updates" to Nexora IDE. Updates stay off until Nexora publishes its own feed.
if [[ -n "${NEXORA_UPDATE_URL}" && -n "${NEXORA_DOWNLOAD_URL}" ]]; then
  setpath "product" "updateUrl" "${NEXORA_UPDATE_URL}"
  setpath "product" "downloadUrl" "${NEXORA_DOWNLOAD_URL}"
else
  jsonTmp=$( jq 'del(.updateUrl, .downloadUrl)' product.json )
  echo "${jsonTmp}" > product.json && unset jsonTmp
fi
