#!/usr/bin/env bash
# Regenerates the images and the animation used in README.md.
#
# The artwork is drawn by docs/make-art.ts, not photographed, so the repository
# ships no third party media. Everything here is reproducible.
set -euo pipefail

cd "$(dirname "$0")/.."
OUT=docs
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$OUT"

echo "→ artwork"
node docs/make-art.ts "$OUT/art.png"

echo "→ a slow push-in over the artwork, so there is motion to convert"
ffmpeg -y -hide_banner -loglevel error \
  -loop 1 -framerate 30 -i "$OUT/art.png" -t 3 \
  -vf "zoompan=z='1.01+0.0011*on':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1600x900" \
  -c:v libx264 -crf 16 -pix_fmt yuv420p "$TMP/src.mp4"

echo "→ the same frame through all three modes"
node src/cli.ts -i "$TMP/src.mp4" -o "$TMP/overlay.png" \
  --cols 580 --width 1600 --height 900 --time 2 >/dev/null
node src/cli.ts -i "$TMP/src.mp4" -o "$TMP/ink.png" \
  --cols 170 --width 1600 --height 900 --time 2 --ink --no-match >/dev/null
node src/cli.ts -i "$TMP/src.mp4" -o "$TMP/paper.png" \
  --cols 170 --width 1600 --height 900 --time 2 --paper "#f7f4ec" --ramp-name standard >/dev/null

echo "→ compare.png (source beside the overlay render)"
ffmpeg -y -hide_banner -loglevel error -ss 2 -i "$TMP/src.mp4" -frames:v 1 "$TMP/frame.png"
ffmpeg -y -hide_banner -loglevel error \
  -i "$TMP/frame.png" -i "$TMP/overlay.png" \
  -filter_complex "[0:v]scale=800:450[a];[1:v]scale=800:450[b];[a][b]hstack=inputs=2" \
  "$OUT/compare.png"

echo "→ modes.png (overlay, ink, paper)"
ffmpeg -y -hide_banner -loglevel error \
  -i "$TMP/overlay.png" -i "$TMP/ink.png" -i "$TMP/paper.png" \
  -filter_complex "[0:v]scale=620:349[a];[1:v]scale=620:349[b];[2:v]scale=620:349[c];[a][b][c]hstack=inputs=3" \
  "$OUT/modes.png"

echo "→ demo.gif (motion)"
node src/cli.ts -i "$TMP/src.mp4" -o "$TMP/anim.mp4" \
  --cols 130 --width 700 --height 394 --fps 12 --crf 20 >/dev/null
ffmpeg -y -hide_banner -loglevel error -i "$TMP/anim.mp4" \
  -vf "split[a][b];[a]palettegen=max_colors=160:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle" \
  -loop 0 "$OUT/demo.gif"

echo
ls -lh "$OUT"
