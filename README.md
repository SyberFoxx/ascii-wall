# ascii-wall

Turn any video into an ASCII video or an ASCII wallpaper, at an exact pixel size,
with one color per character.

```
npm install
node src/server.ts          # http://127.0.0.1:7777
```

**[MANUAL.md](MANUAL.md)** has the workflow, the recipes and the measurements
behind every default. This file is the overview.

Or headless:

```
node src/cli.ts -i clip.mp4 -o ascii.mp4 --cols 220 --width 3840
node src/cli.ts -i clip.mp4 -o wallpaper.png --cols 260 --width 3840 --time 4.2
```

## Why this exists

[ascii-studio](https://github.com/vansh-nagar/ascii-studio) is a good browser toy
but it cannot do what a wallpaper needs: no CLI, output resolution fixed by the
measured canvas, one flat text color, WebM-only export, and 108 MB of
pre-baked frames committed to the repository.

This is the same idea, rebuilt around the three things that actually matter:

**1. Exact pixel size.** You give the target width and column count, and the
font size is solved backwards from them:

```
charWidth = width / cols
fontSize  = charWidth / advanceRatio     (0.6 for most monospace faces)
rows      = round(height / (fontSize * lineHeight))
lineHeightPx = height / rows             <- absorbs the remainder
```

So `--width 3840 --height 2160` produces a 3840x2160 file, not "something around
that". No letterboxing, no scaling afterwards.

**2. One color per character.** The text is drawn once as a white alpha mask,
then punched out of the upscaled source frame with `destination-in`. Every glyph
inherits the color of the pixels behind it, and the cost is one `fillText` per
row instead of one per cell.

**3. One command, no browser.** ffmpeg decodes straight down to the character
grid (`scale=...:flags=area`, so thin lines survive), the frame is rendered, and
the raw RGBA goes into the encoder through a pipe. Nothing touches disk in
between.

## Images too

Anything ffmpeg can decode is a valid source, still or moving:

```
png · jpg · jpeg · webp · bmp · tiff · avif · gif · svg
mp4 · webm · mkv · mov · avi · gif (animated) · webp (animated)
```

A still is a source with one frame: the preview and `export png` work normally,
the timeline is disabled and `export video` is refused with a message rather than
producing a one-frame clip. An animated gif or webp is not a still — it has a
duration, so it goes through the whole video path.

One gotcha worth knowing: seeking to exactly `0.000` makes ffmpeg's image2
demuxer drop the frame for some formats (jpeg), so the seek is skipped when there
is no time to skip.

## The UI

The page is a thin client over the same engine. Every preview is a real render,
fetched as a PNG, so what you see is what the export contains — no second
implementation to drift out of sync.

- columns, width, height, line height, fit, with the resulting grid shown live
- **a live swatch grid**: the current frame rendered with every character ramp,
  side by side, so you pick by eye instead of by name
- invert, threshold, gamma, source or solid color, tint, background
- any detected monospace font
- scrub the timeline, then export mp4 / webm / gif

### Why the same frame looks bright in one ramp and murky in another

A cell's brightness is capped by how much of it the glyph actually covers:

```
brightest cell = 255 * coverage + bg * (1 - coverage)
```

Measured on JetBrains Mono at 1080p:

| ramp | max coverage | brightest cell |
| --- | --- | --- |
| `classic` | 21% | 61 / 255 |
| `terminal` | 35% | 96 / 255 |
| `standard` (68 glyphs) | 36% | 99 / 255 |
| `blocks` / `matrix` | 100% | 255 / 255 |

That is the whole story. A punctuation ramp physically cannot render a white
pixel, so a photographic source always comes out dark, and no gamma setting
changes it — gamma picks a different glyph, it does not add ink.

### Sampling happens in pixel space, not cell space

A character cell is not square: it is about `0.6em` wide and one line tall. So
`cols x rows` is *not* proportional to the frame, and asking ffmpeg to fit a
frame into `cols x rows` makes it letterbox against the wrong aspect and squashes
the picture. Everything is therefore sampled at the output size and the grid is
derived by averaging each cell rectangle (`gridAverage`), which keeps the
characters aligned with the picture behind them.

`test/fidelity.ts` checks this numerically — the per-cell mean of the render
against the per-cell mean of the source:

```
ink only           source 143,133,137  render 118,116,115  mean error 21.9/255
match video 0.90   source 143,133,137  render 150,139,143  mean error  6.3/255
```

### `--overlay` / "match video"

To make the output read as the video rather than as ASCII art, the sampled frame
is painted as the cell background at `overlayDim` and the glyphs on top at
`overlayBoost`, boosted per cell so the scaling never clips one channel on its
own (that is what drags colours toward magenta). The background supplies the light the glyph cannot cover, and
the two blend to the source color; the characters survive as a texture that only
shows at close range.

```
node src/cli.ts -i clip.mp4 -o out.mp4 --cols 300 --width 1920 --overlay 0.86
node src/cli.ts -i clip.mp4 -o out.mp4 --cols 300 --width 1920 --ink   # pure ink
```

`--ink` is the honest halftone: no background image, but then the ramp has to
reach high coverage or the frame stays dark.



## Layout knobs

| Flag | Meaning |
| --- | --- |
| `--cols` | characters per row. The single most important number. |
| `--width` | output width in px |
| `--height` | output height; derived from the source aspect when omitted |
| `--line-height` | line box / font size, default 1.0 |
| `--fit` | `contain` (pad), `cover` (crop), `stretch` |
| `--ramp-name` / `--ramp` | preset or literal ramp, dark → bright |
| `--threshold` | luminance below this becomes a space |
| `--gamma` | >1 lifts midtones, <1 crushes them |
| `--color` | `source` or `solid` |
| `--tint` | 0 = raw sampled color, 1 = solid `--fg` |
| `--text` | print the rows to stdout instead of writing a file |

## Density: keep the cell size constant, not the column count

What matters is the size of one cell in pixels, not how many columns you type.
A cell below ~3px stops reading as a lattice and starts behaving like fine film
grain; above ~8px every cell is a visible tile and the whole thing reads as a
mosaic instead of an image.

Measured against a 1920x1080 source (sharpness = mean absolute gradient):

| cols at 1920 | cell | glyph | sharpness | look |
| --- | --- | --- | --- | --- |
| 150 | 12.8px | 21px | — | bold characters, obviously ASCII |
| 220 | 8.7px | 14.5px | 4.40 | texture visible, image slightly veiled |
| **700** | **2.7px** | **4.6px** | **4.36** | **fine grain, reads as the video** |
| source | — | — | 4.75 | |

So the rule is `cols ≈ width / 2.75`. The UI rescales columns when you change the
output width, so density survives a resolution change.

Cost: 700 columns is 6.3 rendered frames per second, so a 16s clip at 60fps takes
about two and a half minutes.

## Animated wallpapers on Linux

`hyprpaper` and `swaybg` only take stills. For motion you need `mpvpaper`:

```
mpvpaper -o "no-audio --loop" DP-1 ascii.mp4
```

## Requirements

Node 23.6 or newer (the source is TypeScript run directly by Node, there is no
build step) and ffmpeg on `PATH`. Nothing else.

## Notes

- The raster check warns you when a ramp glyph is missing from the chosen font
  (it would render as a box) or comes from a proportional fallback (it would
  drift columns). Cheap to check, expensive to discover after 900 frames.
- Video export keeps the original audio when the source has a track.
- `@napi-rs/canvas` ships prebuilt binaries, so there is no cairo or pango to
  install. `ffmpeg` is the only system dependency.
