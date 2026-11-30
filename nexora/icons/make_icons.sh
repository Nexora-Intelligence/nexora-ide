#!/usr/bin/env bash
# Regenerates the app icons under src/{stable,insider}/resources from nexora-ide.svg.
# Needs: rsvg-convert, magick (ImageMagick), iconutil (macOS). Run from anywhere.
set -euo pipefail

HERE="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
ROOT="$( cd "${HERE}/../.." && pwd )"
SVG="${HERE}/nexora-ide.svg"
TMP="$( mktemp -d )"
trap 'rm -rf "${TMP}"' EXIT

png() { rsvg-convert -w "$1" -h "$1" "${SVG}" -o "$2"; }

# macOS .icns
ICONSET="${TMP}/code.iconset"
mkdir -p "${ICONSET}"
for size in 16 32 128 256 512; do
  png "${size}" "${ICONSET}/icon_${size}x${size}.png"
  png "$(( size * 2 ))" "${ICONSET}/icon_${size}x${size}@2x.png"
done
iconutil -c icns "${ICONSET}" -o "${TMP}/code.icns"

# Windows .ico and tiles, web favicon
for size in 16 24 32 48 64 128 256; do png "${size}" "${TMP}/ico_${size}.png"; done
magick "${TMP}"/ico_{16,24,32,48,64,128,256}.png "${TMP}/code.ico"
magick "${TMP}"/ico_{16,32,48}.png "${TMP}/favicon.ico"
png 1024 "${TMP}/1024.png"
png 150 "${TMP}/150.png"
png 70 "${TMP}/70.png"

for quality in stable insider; do
  RES="${ROOT}/src/${quality}/resources"
  [[ -d "${RES}" ]] || continue
  cp "${TMP}/code.icns" "${RES}/darwin/code.icns"
  cp "${TMP}/1024.png" "${RES}/linux/code.png"
  cp "${SVG}" "${RES}/linux/code.svg"
  cp "${TMP}/1024.png" "${RES}/server/code-192.png"
  cp "${TMP}/1024.png" "${RES}/server/code-512.png"
  cp "${TMP}/favicon.ico" "${RES}/server/favicon.ico"
  cp "${TMP}/code.ico" "${RES}/win32/code.ico"
  cp "${TMP}/150.png" "${RES}/win32/code_150x150.png"
  cp "${TMP}/70.png" "${RES}/win32/code_70x70.png"
done

echo "icons written under ${ROOT}/src/*/resources"
