#!/usr/bin/env node
/**
 * Headless entry point. Same engine as the browser UI, no server involved.
 */

import { existsSync } from "node:fs";
import { basename, extname, resolve } from "node:path";

import { discoverFonts } from "./fonts.ts";
import { diagnoseRamp } from "./layout.ts";
import { rowsFromRGBA, RAMPS, resolveRamp } from "./ramp.ts";
import { extractFrameRGBA, probe, type Fit } from "./extract.ts";
import { DEFAULT_SETTINGS, buildLayout, renderStill, renderVideo, type Settings } from "./engine.ts";
import type { Format } from "./encode.ts";
import type { ColorMode } from "./render.ts";

type Args = Record<string, string | true>;

function parseArgs(argv: string[]): Args {
  const out: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("-")) continue;
    const key = token.replace(/^--?/, "");
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = true;
      continue;
    }
    out[key] = next;
    i++;
  }
  return out;
}

function num(value: string | true | undefined, fallback: number): number {
  if (value === undefined || value === true) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function str(value: string | true | undefined, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

const HELP = `
ascii-wall — turn any video into a pixel-exact ASCII video or wallpaper

Usage
  ascii-wall -i input.mp4 -o output.mp4            # video
  ascii-wall -i input.mp4 -o wallpaper.png --time 3.2   # still

Layout
  --cols <n>          characters per row (default 200)
  --width <px>        output width (default 1920)
  --height <px>       output height (default: derived from the source aspect)
  --line-height <f>   line box / font size (default 1.0)
  --fit <mode>        contain | cover | stretch (default contain)

Look
  --ramp-name <name>  ${Object.keys(RAMPS).join(", ")}
  --ramp <chars>      custom ramp, high index = bright
  --invert            reverse the ramp
  --threshold <0-255> luminance below this becomes a space (default 8)
  --gamma <f>         >1 lifts midtones, <1 crushes them (default 1)
  --color <mode>      source | solid (default source)
  --fg <hex>          text color for solid mode (default #e8e8e8)
  --bg <hex>          background (default #0a0a0a)
  --tint <0-1>        blend sampled color toward --fg (default 0)
  --match             compensate ink coverage so cells average the source (default on)
  --no-match          leave the raw sampled color alone, classic ASCII look
  --overlay <0-1>     paint the frame behind the glyphs at this opacity (default 0.86)
  --ink               pure ink only, no background image
  --paper <#hex>      real ASCII: this paper colour, dark glyphs, no background

Video
  --fps <n>           output frame rate (default: source fps)
  --format <fmt>      mp4 | webm | gif (default: from the output extension)
  --crf <n>           quality, lower is better (default 20)
  --gif-width <px>    gif downscale width (default 800)

Misc
  --font <name|path>  font family or .ttf path (default: first detected mono)
  --time <seconds>    moment to grab for stills
  --text              print the ASCII rows to stdout instead of a file
  --fonts             list detected monospace fonts
  -h, --help
`.trim();

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help || args.h) {
    console.log(HELP);
    return;
  }

  if (args.fonts) {
    for (const font of discoverFonts()) {
      console.log(`${font.family.padEnd(22)} advance ${font.advanceRatio.toFixed(3)}  ${font.path}`);
    }
    return;
  }

  const input = str(args.i ?? args.input, "");
  if (!input) {
    console.error(HELP);
    process.exit(1);
  }
  if (!existsSync(input)) {
    console.error(`Input not found: ${input}`);
    process.exit(1);
  }

  const rampName = str(args["ramp-name"], "");
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    cols: num(args.cols, DEFAULT_SETTINGS.cols),
    width: num(args.width, DEFAULT_SETTINGS.width),
    height: args.height ? num(args.height, 0) : undefined,
    fps: args.fps ? num(args.fps, 0) : undefined,
    fit: str(args.fit, DEFAULT_SETTINGS.fit) as Fit,
    lineHeight: num(args["line-height"], DEFAULT_SETTINGS.lineHeight),
    font: str(args.font, ""),
    ramp: str(args.ramp, rampName ? RAMPS[rampName] ?? "" : ""),
    threshold: num(args.threshold, DEFAULT_SETTINGS.threshold),
    gamma: num(args.gamma, DEFAULT_SETTINGS.gamma),
    invert: Boolean(args.invert),
    colorMode: str(args.color, DEFAULT_SETTINGS.colorMode) as ColorMode,
    fg: str(args.fg, DEFAULT_SETTINGS.fg),
    bg: str(args.bg, DEFAULT_SETTINGS.bg),
    tint: num(args.tint, DEFAULT_SETTINGS.tint),
    compensate: args["no-match"] ? false : Boolean(args.match) || DEFAULT_SETTINGS.compensate,
    overlayDim: args.ink ? 0 : num(args.overlay, DEFAULT_SETTINGS.overlayDim),
    overlayBoost: DEFAULT_SETTINGS.overlayBoost,
    paper: str(args.paper, DEFAULT_SETTINGS.paper),
    crf: num(args.crf, DEFAULT_SETTINGS.crf),
  };

  if (rampName && !RAMPS[rampName]) {
    console.error(`Unknown ramp "${rampName}". Options: ${Object.keys(RAMPS).join(", ")}`);
    process.exit(1);
  }

  const info = await probe(input);
  const { layout, font } = buildLayout(settings, info.width, info.height);

  const diagnosis = diagnoseRamp(font.family, resolveRamp(settings.ramp, settings.invert));
  if (diagnosis.missing.length > 0) {
    console.error(
      `⚠ ${diagnosis.missing.length} ramp glyph(s) are not in ${font.family} and will render as boxes: ${diagnosis.missing.slice(0, 12).join(" ")}`,
    );
  }
  if (diagnosis.drifting.length > 0) {
    console.error(
      `⚠ ${diagnosis.drifting.length} ramp glyph(s) are not monospaced in ${font.family} and will drift columns: ${diagnosis.drifting.slice(0, 12).join(" ")}`,
    );
  }

  if (args.text) {
    const sample = await extractFrameRGBA(input, {
      cols: layout.cols,
      rows: layout.rows,
      fit: settings.fit,
      time: num(args.time, 0),
    });
    const rows = rowsFromRGBA(sample, layout.cols, layout.rows, {
      ramp: settings.ramp,
      threshold: settings.threshold,
      gamma: settings.gamma,
      invert: settings.invert,
    });
    console.log(rows.join("\n"));
    return;
  }

  const output = resolve(str(args.o ?? args.output, ""));
  if (!output) {
    console.error("Missing -o output path.");
    process.exit(1);
  }

  const ext = extname(output).slice(1).toLowerCase();
  const STILL_EXT = new Set(["png", "jpg", "jpeg", "webp"]);
  const requested = str(args.format, "");
  const isStill = Boolean(args.still) || STILL_EXT.has(requested) || (requested === "" && STILL_EXT.has(ext));
  const format = (requested || ext === "webm" || ext === "gif" ? requested || ext : "mp4") as Format;

  if (!isStill) {
    const started = Date.now();
    process.stderr.write(
      `→ ${basename(input)}  ${info.width}x${info.height} @ ${info.fps.toFixed(2)}fps → ${layout.cols}x${layout.rows} chars, ${layout.width}x${layout.height}px (font ${layout.fontSize.toFixed(2)}px ${font.family})\n`,
    );

    let lastLine = 0;
    const result = await renderVideo({
      input,
      output,
      settings,
      format,
      gifWidth: args["gif-width"] ? num(args["gif-width"], 800) : undefined,
      onProgress: (done, total, stage) => {
        if (stage === "rendering" && Date.now() - lastLine < 200) return;
        lastLine = Date.now();
        const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;
        process.stderr.write(`\r  ${stage.padEnd(18)} ${String(done).padStart(5)}/${total}  ${pct.toFixed(1).padStart(5)}%`);
      },
    });
    process.stderr.write(`\n✓ ${resolve(result.output)}  ${result.frames} frames in ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
    return;
  }

  const png = await renderStill(input, settings, num(args.time, 0));
  const { writeFileSync } = await import("node:fs");
  writeFileSync(output, png);
  console.log(`✓ ${output}  ${layout.width}x${layout.height}px  ${layout.cols}x${layout.rows} chars`);
}

main().catch((error) => {
  console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
