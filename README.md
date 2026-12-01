# ascii-wall

Turn any video or image into an **ASCII video or wallpaper at an exact pixel size**, with one colour per character.

![ascii-wall converting a generated sunset scene](docs/demo.gif)

Most ASCII converters show you a preview and leave you guessing what the file will
be. This one solves the layout backwards from the size you asked for, so
`--width 3840 --height 2160` gives you a 3840×2160 file — not something close that
you rescale afterwards and blur.

```
npm install
node src/server.ts        # http://127.0.0.1:7777
```

Headless:

```bash
node src/cli.ts -i clip.mp4  -o out.mp4   --cols 700  --width 1920
node src/cli.ts -i still.png -o wall.png  --cols 1400 --width 3840 --height 2160
```

`ffmpeg` on `PATH` and Node 23.6+ is the whole requirement. No cairo, no build step.

## Why it looks different

![source on the left, ASCII on the right](docs/compare.png)

*Left: the source. Right: the ASCII render at 580 columns. Same pixels, same colours — zoom in and the characters appear.*

Three decisions do the work:

**Exact size, solved backwards.** You give a width and a column count; the font
size is derived from them, and the row count absorbs the remainder:

```
charWidth    = width / cols
fontSize     = charWidth / advanceRatio      # 0.6 for most monospace faces
rows         = round(height / (fontSize * lineHeight))
lineHeightPx = height / rows                 # <- absorbs the rounding
```

so `cols * charWidth === width` and `rows * lineHeightPx === height` to floating
point precision.

**One colour per character.** The text is drawn once as a white alpha mask, then
punched out of the frame behind it with `destination-in`. Every glyph inherits the
colour of the pixels it covers, and it costs one `fillText` per row instead of one
per cell.

**Sampling in pixel space.** A cell is about `0.6em` wide and one line tall, so
`cols x rows` is *not* proportional to the frame. Asking ffmpeg to fit an image into
`cols x rows` letterboxes against the wrong aspect and squashes it. Everything is
sampled at the output size and the character grid is derived by averaging each cell
rectangle.

## Three output modes

![overlay, ink, paper](docs/modes.png)

*Overlay, ink, paper — the same frame, the same source.*

| mode | flag | what carries the image | brightness vs source |
| --- | --- | --- | --- |
| **overlay** | default | the frame, behind the glyphs | ~100% |
| **ink** | `--ink` | the glyphs alone, on black | ~34% |
| **paper** | `--paper "#f7f4ec"` | the glyphs alone, on a light page | ~160% |

**Overlay** is what most people want from a wallpaper: it reads as the video, and
the characters show up when you look closely. It is not "really" ASCII — the image
is in the background.

**Ink** is really ASCII: every pixel comes from a glyph. It is also darker, and no
setting fixes that.

**Paper** is really ASCII and keeps the full tonal range, because the paper supplies
white and the glyphs supply ink. The page comes out light.

## The number that explains everything

A glyph covers only part of its cell. Measured on JetBrains Mono with
`node test/coverage.ts`:

| ramp | max coverage | brightest cell on black | darkest cell on paper |
| --- | --- | --- | --- |
| `classic` (` .'\`^,:;Il!i…`) | 21% | 61/255 | 201/255 |
| `standard` (68 glyphs) | 36% | 99/255 | 163/255 |
| `blocks` (` ░▒▓█`) | 100% | 255/255 | 0/255 |

That is the whole story. **A punctuation ramp cannot render a white pixel on black,
and cannot render a black pixel on paper.** It is the shape of the letter, not a
setting. Only a ramp that reaches full coverage — blocks — can span the full range.

So if you want characters that are unmistakably characters *and* the image's
brightness, pick your poison: `blocks`, or a mode above.

## Density: keep the cell size constant

`cols ≈ width / 2.75`. Below ~3px per cell the texture stops reading as a lattice
and behaves like fine grain; above ~8px every cell is a visible tile and the frame
reads as a mosaic. The bad middle is 200–400 columns at 1080p.

| width | columns | cell |
| --- | --- | --- |
| 1920 | 700 | 2.7px |
| 2560 | 933 | 2.7px |
| 3840 | 1400 | 2.7px |

The UI rescales columns when you change the output width, so density survives a
resolution change.

## CLI

```bash
node src/cli.ts -i in.mp4 -o out.mp4 --cols 700 --width 1920
node src/cli.ts -i in.mp4 -o wall.png --cols 1400 --width 3840 --time 8
node src/cli.ts --fonts
node src/cli.ts --help
```

| flag | meaning |
| --- | --- |
| `--cols` | characters per row. The one number that matters. |
| `--width` / `--height` | output size; height follows the source aspect when omitted |
| `--line-height` | line box / font size, default `1.0` |
| `--fit` | `contain` (pad), `cover` (crop), `stretch` |
| `--ramp-name` / `--ramp` | preset or literal ramp, dark → bright |
| `--threshold` | luminance below this becomes a space |
| `--gamma` | `>1` lifts midtones, `<1` crushes them |
| `--color` | `source` or `solid` |
| `--fg` / `--bg` | text and background colours |
| `--ink` | glyphs only, no background image |
| `--paper <#hex>` | real ASCII on a light page |
| `--overlay <0-1>` | opacity of the frame behind the glyphs |
| `--fps` `--format` `--crf` | video output: `mp4`, `webm`, `gif` |
| `--time` | moment to grab for a still |
| `--text` | print the rows to stdout instead of writing a file |

## The UI

The page is a thin client over the same engine. Every preview is a real render
fetched as a PNG, so what you see is byte for byte what the export contains — there
is no second implementation to drift out of sync.

- a live swatch grid: the current frame rendered with every ramp, side by side
- a size badge that reports the dimensions of the PNG the server actually produced,
  and turns red if they differ from the ones you asked for
- `fit` / `100%` zoom, so you can judge the real glyph size instead of a thumbnail
- drag a video or an image, scrub the timeline, export

## Sources

Anything ffmpeg decodes:

```
mp4 · webm · mkv · mov · avi · gif · webp
png · jpg · bmp · tiff · avif · svg
```

A still is a source with one frame: preview and `export png` work, the timeline is
disabled and video export is refused rather than producing a one-frame clip. An
animated gif or webp is not a still — it has a duration, so it takes the video path.

## Tests

```bash
node test/check.ts             # 28 invariants: layout, sampling, colour, encode
node test/coverage.ts          # ink coverage per glyph, per ramp
node test/fidelity.ts clip.mp4 # per-cell brightness error against the source
node test/probe-wallpapers.ts  # metadata readback for a folder of sources
```

`test/coverage.ts` produced the table above. `test/fidelity.ts` compares the
per-cell mean of a render against the per-cell mean of the source, which is what
"looks washed out" actually means numerically.

## Docs

[MANUAL.md](MANUAL.md) — requirements, recipes, and the measurements behind every
default, including the gotchas (tmpfs scratch, wallpaper daemons rewriting your
output, HEIC support depending on your ffmpeg build).

## Credits

The luminance-to-character mapping (luminance via `0.299R + 0.587G + 0.114B`,
threshold to space, linear index into a ramp) is derived from
[ascii-studio](https://github.com/vansh-nagar/ascii-studio) by Vansh Nagar, MIT
licensed. See [NOTICE](NOTICE) for exactly what was taken. Everything else —
backwards layout solving, per-character colour through a text mask, pixel-space
sampling, encoder piping, the CLI and the UI — is original.

MIT licensed, see [LICENSE](LICENSE).
