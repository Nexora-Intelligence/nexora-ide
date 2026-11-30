# shellcheck shell=bash
# Sourced by build.sh from inside ./vscode, after the platform packaging task.
# Builds the Rust engine (../engine) and places it in the packaged app at
# <appRoot>/bin/nexora-engine, where the Nexora IDE extension looks for it.

if [[ "${SHOULD_BUILD_ENGINE}" == "no" ]]; then
  echo "Skipping engine build"
  return 0
fi

NEXORA_NAME_SHORT="$( node -p "require(\"./product.json\").nameShort" )"

case "${OS_NAME}-${VSCODE_ARCH}" in
  osx-arm64)
    NEXORA_ENGINE_TARGET="aarch64-apple-darwin"
    NEXORA_APP_ROOT="../VSCode-darwin-${VSCODE_ARCH}/${NEXORA_NAME_SHORT}.app/Contents/Resources/app"
    ;;
  osx-x64)
    NEXORA_ENGINE_TARGET="x86_64-apple-darwin"
    NEXORA_APP_ROOT="../VSCode-darwin-${VSCODE_ARCH}/${NEXORA_NAME_SHORT}.app/Contents/Resources/app"
    ;;
  linux-x64)
    NEXORA_ENGINE_TARGET="x86_64-unknown-linux-gnu"
    NEXORA_APP_ROOT="../VSCode-linux-${VSCODE_ARCH}/resources/app"
    ;;
  linux-arm64)
    NEXORA_ENGINE_TARGET="aarch64-unknown-linux-gnu"
    NEXORA_APP_ROOT="../VSCode-linux-${VSCODE_ARCH}/resources/app"
    ;;
  *)
    echo "No engine build defined for ${OS_NAME}-${VSCODE_ARCH}" >&2
    exit 1
    ;;
esac

if [[ ! -d "${NEXORA_APP_ROOT}" ]]; then
  echo "Packaged app not found at ${NEXORA_APP_ROOT}" >&2
  exit 1
fi

rustup target add "${NEXORA_ENGINE_TARGET}"
cargo build --release --locked --manifest-path ../engine/Cargo.toml --target "${NEXORA_ENGINE_TARGET}"

mkdir -p "${NEXORA_APP_ROOT}/bin"
cp "../engine/target/${NEXORA_ENGINE_TARGET}/release/nexora-engine" "${NEXORA_APP_ROOT}/bin/nexora-engine"
chmod 755 "${NEXORA_APP_ROOT}/bin/nexora-engine"
