# shellcheck shell=bash
# Sourced by build.sh from inside ./vscode, after `vscode-min-prepack` has
# filled .build/extensions and before the platform packaging task copies that
# directory into the app. Everything placed here ships as a built-in extension.

NEXORA_EXT_DEST=".build/extensions"

if [[ ! -d "${NEXORA_EXT_DEST}" ]]; then
  echo "${NEXORA_EXT_DEST} is missing: the prepack step did not run" >&2
  exit 1
fi

# 1. Extensions pinned in nexora/extensions/builtin.json (downloaded, checksum-verified).
NEXORA_EXT_TMP="$( mktemp -d )"

while IFS=$'\t' read -r EXT_NAME EXT_ID EXT_VERSION EXT_URL EXT_SHA EXT_PRIMARY_VIEW; do
  echo "Bundling ${EXT_ID}@${EXT_VERSION}"

  EXT_VSIX="${NEXORA_EXT_TMP}/${EXT_NAME}.vsix"
  curl --fail --silent --show-error --location --retry 5 --retry-delay 10 -o "${EXT_VSIX}" "${EXT_URL}"

  EXT_ACTUAL="$( shasum -a 256 "${EXT_VSIX}" | cut -d' ' -f1 )"
  if [[ "${EXT_ACTUAL}" != "${EXT_SHA}" ]]; then
    echo "Checksum mismatch for ${EXT_ID}: expected ${EXT_SHA}, got ${EXT_ACTUAL}" >&2
    exit 1
  fi

  unzip -q "${EXT_VSIX}" 'extension/*' -d "${NEXORA_EXT_TMP}/${EXT_NAME}"

  EXT_FOUND="$( jq -r '"\(.publisher).\(.name)@\(.version)"' "${NEXORA_EXT_TMP}/${EXT_NAME}/extension/package.json" )"
  if [[ "${EXT_FOUND}" != "${EXT_ID}@${EXT_VERSION}" ]]; then
    echo "Unexpected extension in ${EXT_URL}: ${EXT_FOUND}" >&2
    exit 1
  fi

  # An extension with a primary view opens with that view taking the panel and
  # its other views collapsed beneath it, instead of every view sharing the
  # height equally. Only the starting state changes; people can expand them.
  if [[ -n "${EXT_PRIMARY_VIEW}" ]]; then
    EXT_MANIFEST="${NEXORA_EXT_TMP}/${EXT_NAME}/extension/package.json"
    if [[ "$( jq --arg view "${EXT_PRIMARY_VIEW}" '[.contributes.views[]?[]? | select(.id == $view)] | length' "${EXT_MANIFEST}" )" != "1" ]]; then
      echo "${EXT_ID} has no view ${EXT_PRIMARY_VIEW}: update primaryView in nexora/extensions/builtin.json" >&2
      exit 1
    fi
    jsonTmp=$( jq --arg view "${EXT_PRIMARY_VIEW}" '.contributes.views |= with_entries(.value |= map(if .id == $view then . else . + { visibility: "collapsed" } end))' "${EXT_MANIFEST}" )
    printf '%s\n' "${jsonTmp}" > "${EXT_MANIFEST}" && unset jsonTmp
  fi

  rm -rf "${NEXORA_EXT_DEST:?}/${EXT_NAME}"
  mv "${NEXORA_EXT_TMP}/${EXT_NAME}/extension" "${NEXORA_EXT_DEST}/${EXT_NAME}"
done < <( jq -r '.[] | [.name, .id, .version, .url, .sha256, (.primaryView // "")] | @tsv' ../nexora/extensions/builtin.json )

rm -rf "${NEXORA_EXT_TMP}"

# 2. Extensions kept in this repo (plain JavaScript, no build step).
for EXT_DIR in ../nexora/extensions/*/; do
  if [[ -f "${EXT_DIR}package.json" ]]; then
    EXT_NAME="$( basename "${EXT_DIR}" )"
    echo "Bundling local extension ${EXT_NAME}"
    rm -rf "${NEXORA_EXT_DEST:?}/${EXT_NAME}"
    mkdir -p "${NEXORA_EXT_DEST}/${EXT_NAME}"
    # tests stay out of the shipped app
    rsync -a --exclude 'test/' --exclude '*.test.js' "${EXT_DIR}" "${NEXORA_EXT_DEST}/${EXT_NAME}/"
  fi
done
