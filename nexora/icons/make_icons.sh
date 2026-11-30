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

# In-app artwork: the watermark behind an empty editor (one per theme kind)
# and the icon the window chrome uses. The mark is the same one as the app
# icon, drawn in a single flat colour for the watermark.
MARK='<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" stroke="none"/><path d="M20 3v4M22 5h-4M4 17v2M5 18H3" fill="none"/>'

letterpress() { # <file> <colour> <opacity>
  cat > "$1" <<SVG
<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 24 24">
  <g fill="$2" stroke="$2" opacity="$3" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${MARK}</g>
</svg>
SVG
}

for quality in stable insider; do
  MEDIA="${ROOT}/src/${quality}/src/vs/workbench/browser"
  [[ -d "${MEDIA}" ]] || continue
  letterpress "${MEDIA}/parts/editor/media/letterpress-light.svg" "#B2B2B2" "0.1"
  letterpress "${MEDIA}/parts/editor/media/letterpress-hcLight.svg" "#B2B2B2" "1"
  letterpress "${MEDIA}/parts/editor/media/letterpress-dark.svg" "#B2B2B2" "0.3"
  letterpress "${MEDIA}/parts/editor/media/letterpress-hcDark.svg" "#3C3C3C" "1"
  cp "${SVG}" "${MEDIA}/media/code-icon.svg"
done

echo "icons written under ${ROOT}/src/*/resources and ${ROOT}/src/*/src"
