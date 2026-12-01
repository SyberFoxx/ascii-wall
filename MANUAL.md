# Manual

Everything here was measured on this machine, not guessed. Where a number looks
arbitrary it comes from `test/coverage.ts` or `test/fidelity.ts`, which you can
run yourself.

## Requirements

- **Node 23.6 or newer.** The source is TypeScript run directly by Node's type
  stripping; there is no build step. On older versions you would need `--experimental-strip-types` or a transpiler.
- **ffmpeg and ffprobe** on `PATH`. That is the only system dependency.
- No cairo, no pango: `@napi-rs/canvas` ships prebuilt binaries.

```bash
npm install
node src/server.ts        # http://127.0.0.1:7777
node src/cli.ts --help
```

## The one rule: density

Cell size in pixels is what matters. Column count is just how you express it.

```
cols ≈ width / 2.75
```

| width | cols | cell | result |
| --- | --- | --- | --- |
| 1920 | 700 | 2.7px | fine grain, reads as the video |
| 2560 | 933 | 2.7px | same look, more pixels |
| 3840 | 1400 | 2.7px | same look, more pixels |

Below ~3px per cell the texture stops reading as a lattice and behaves like
grain. Above ~8px every cell is a visible tile and the frame reads as a mosaic.
The 200-400 range is the bad middle: too coarse to disappear, too fine to read as
characters.

The UI rescales columns when you change the output width, so density survives a
resolution change.

## Three output modes, and what each one can physically do

A glyph covers only part of its cell. Measured on JetBrains Mono
(`node test/coverage.ts`):

| ramp | max coverage | brightest cell on black | darkest cell on paper |
| --- | --- | --- | --- |
| `classic` | 21% | 61/255 | 201/255 |
| `standard` | 36% | 99/255 | 163/255 |
| `blocks` | 100% | 255/255 | 0/255 |

That table is the whole story. Read it as: **a punctuation ramp cannot render a
white pixel on black, and cannot render a black pixel on paper.** It is the
shape of the letter, not a setting.

### 1. `overlay` — looks like the video (default)

The frame is painted at `overlayDim` and the glyphs go on top, brighter. The
background carries the picture, so brightness is exact and sharpness is near the
source. The characters are a texture on top, **not** the image. If someone tells
you this is not really ASCII, they are right.

```bash
node src/cli.ts -i clip.mp4 -o out.mp4 --cols 700 --width 1920
```

`--overlay 0.85` makes the characters obvious and veils the image.
`--overlay 1` is the sharpest and the characters barely show.

### 2. `ink` — real ASCII, dark

No background image: every pixel comes from a glyph. Brightness caps at the
coverage ceiling, so it lands around a third of the source. This is what ASCII
art looked like on a terminal, and the darkness is not a bug.

```bash
node src/cli.ts -i clip.mp4 -o out.mp4 --cols 220 --width 1920 --ink
```

### 3. `paper` — real ASCII, full range, light page

Dark glyphs on a light page. The paper supplies white and the glyphs supply ink,
so a space is a highlight and a solid glyph is a shadow. Every pixel still comes
from a character, and the cell average is solved to match the source exactly.

```bash
node src/cli.ts -i still.png -o wall.png --paper "#f7f4ec" --ramp-name blocks --cols 700 --width 3840
```

With `blocks` the full tonal range is reachable. With `classic` or `standard` the
ramp cannot go darker than 163/255 and the page comes out washed; the tool
stretches the mapping across the coverage it actually has, so the image stays
readable at reduced contrast. That is a limit of letterforms, not of the code.

## Recipes

**Animated wallpaper, 1080p60, looks like the video**

```bash
node src/cli.ts -i in.mp4 -o out.mp4 \
  --cols 700 --width 1920 --height 1080 --fps 60 --crf 17
```

**One frame, exact 4K, from a 4K source**

```bash
node src/cli.ts -i in.mp4 -o wall.png --cols 1400 --width 3840 --height 2160 --time 8
```

**Printed-poster look, real ASCII, from a still image**

```bash
node src/cli.ts -i art.png -o poster.png \
  --paper "#f7f4ec" --ramp-name standard --cols 400 --width 2560
```

**Dark ASCII, characters unmistakable**

```bash
node src/cli.ts -i in.mp4 -o out.mp4 --cols 140 --width 1920 --ink --no-match
```

## Sources

Anything ffmpeg decodes: `mp4 webm mkv mov avi gif webp png jpg bmp tiff avif svg`.
A still is a source with one frame: preview and `export png` work, the timeline is
disabled and video export is refused rather than producing a one-frame clip.
Animated gif and webp are not stills.

Verify a whole folder:

```bash
node test/probe-wallpapers.ts ~/Pictures/Wallpapers
```

## Gotchas worth knowing

- **`/tmp` is tmpfs on most distros.** The server keeps at most two sources and
  eight renders alive and prunes the rest, but a 100MB wallpaper still occupies
  RAM while it is loaded. Keep that in mind with big libraries.
- **Wallpaper daemons mangle output.** A daemon that watches `~/Pictures` may
  re-encode or resize whatever you write there (this machine's `ryogami` turned a
  3840x2160 PNG into a 2560x1440 webp). Write somewhere else, then move.
- **HEIC depends on your ffmpeg build.** It has no encoder here, so it could not
  be tested. Everything else above is verified.
- **Rendering cost at 700 columns is about 6 frames per second.** A 16s clip at
  60fps takes roughly two and a half minutes. Lower columns render faster.

## Tests

```bash
node test/check.ts             # 28 invariants: layout, sampling, colour, encode
node test/coverage.ts          # ink coverage per glyph, per ramp
node test/fidelity.ts clip.mp4 # per-cell brightness error vs the source
node test/probe-wallpapers.ts  # metadata readback for a folder of sources
```
