/**
 * Invariant checks. No test framework, no mocks: it renders real frames and
 * inspects the real bytes.
 *
 *   node test/check.ts
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pickFont } from "../src/fonts.ts";
import { solveLayout } from "../src/layout.ts";
import { rowsFromRGBA, resolveRamp, RAMPS } from "../src/ramp.ts";
import { FrameRenderer } from "../src/render.ts";
import { DEFAULT_SETTINGS, renderStill, renderVideo } from "../src/engine.ts";

let failures = 0;
let checks = 0;

function ok(name: string, condition: boolean, detail = "") {
  checks++;
  if (condition) {
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function eq(name: string, actual: unknown, expected: unknown) {
  ok(name, actual === expected, `expected ${String(expected)}, got ${String(actual)}`);
}

function section(title: string) {
  console.log(`\n${title}`);
}

const font = pickFont();
const work = mkdtempSync(join(tmpdir(), "ascii-wall-test-"));

/* ---------------------------------------------------------------- layout */
section("layout solving");
for (const [w, h, cols] of [
  [3840, 2160, 200],
  [1920, 1080, 120],
  [2560, 1440, 333],
  [1080, 1920, 64],
  [800, 600, 999],
]) {
  const l = solveLayout({ width: w, height: h, cols, advanceRatio: font.advanceRatio, lineHeight: 1, fontFamily: font.family });
  const widthError = Math.abs(l.cols * l.charWidth - l.width);
  const heightError = Math.abs(l.rows * l.lineHeightPx - l.height);
  ok(`${w}x${h} @ ${cols} cols fills the width`, widthError < 1e-6, `error ${widthError}`);
  ok(`${w}x${h} @ ${cols} cols fills the height`, heightError < 1e-6, `error ${heightError}`);
}

const scaled = solveLayout({ width: 1920, height: 1080, cols: 100, advanceRatio: 0.6, lineHeight: 1, fontFamily: font.family });
// 1920/100 = 19.2 px per cell, /0.6 = 32px glyph, 1080/32 = 33.75 -> 34 rows
eq("font size follows the cell width", Number(scaled.fontSize.toFixed(3)), 32);
eq("rows absorb the rounding", scaled.rows, 34);

/* ------------------------------------------------------------- sampling */
section("luminance ramp");
const ramp = resolveRamp(RAMPS.terminal, false); // " .:-=+*#%@"
const rampArr = [...ramp];

// one row of 5 pixels: black, 60, 128, 200, white
const pixels = new Uint8Array([
  0, 0, 0, 255,
  60, 60, 60, 255,
  128, 128, 128, 255,
  200, 200, 200, 255,
  255, 255, 255, 255,
]);
const row = rowsFromRGBA(pixels, 5, 1, { ramp, threshold: 8, gamma: 1, invert: false })[0];
const indexOf = (line: string) => [...line].map((ch) => rampArr.indexOf(ch));
const baseIndex = indexOf(row);
eq("black below threshold becomes a space", row[0], " ");
eq("mid grey lands mid ramp", rampArr.includes(row[2]), true);
eq("white lands on the last glyph", row[4], rampArr[rampArr.length - 1]);
ok(
  "brightness maps to a non-decreasing ramp index",
  baseIndex[0] <= baseIndex[1] && baseIndex[1] <= baseIndex[2] && baseIndex[2] <= baseIndex[3] && baseIndex[3] <= baseIndex[4],
  baseIndex.join(","),
);

const inverted = rowsFromRGBA(pixels, 5, 1, { ramp, threshold: 8, gamma: 1, invert: true })[0];
eq("invert swaps the ends", inverted[4], " ");

const gammaLift = rowsFromRGBA(pixels, 5, 1, { ramp, threshold: 8, gamma: 2, invert: false })[0];
ok(
  "gamma > 1 lifts midtones",
  indexOf(gammaLift)[2] > baseIndex[2],
  `index ${indexOf(gammaLift)[2]} vs ${baseIndex[2]}`,
);

/* -------------------------------------------------------------- render */
section("rendering");
const layout = solveLayout({ width: 640, height: 360, cols: 80, advanceRatio: font.advanceRatio, lineHeight: 1, fontFamily: font.family });
const renderer = new FrameRenderer({
  layout,
  bg: "#000000",
  fg: "#ffffff",
  colorMode: "source",
  tint: 0,
});

const cols = layout.cols;
const rowsN = layout.rows;
const grid = new Uint8Array(cols * rowsN * 4);
for (let i = 0; i < cols * rowsN; i++) {
  grid[i * 4] = 255; // red
  grid[i * 4 + 1] = 0;
  grid[i * 4 + 2] = 0;
  grid[i * 4 + 3] = 255;
}

const textRows = new Array(rowsN).fill("#".repeat(cols));
const rgba = renderer.render(textRows, grid);
eq("frame buffer is width*height*4", rgba.length, layout.width * layout.height * 4);

let opaque = true;
for (let i = 3; i < rgba.length; i += 4) {
  if (rgba[i] !== 255) {
    opaque = false;
    break;
  }
}
ok("background makes every pixel opaque", opaque);

// the source is pure red, so every visible glyph pixel must be reddish
let reddish = 0;
let visible = 0;
for (let i = 0; i < rgba.length; i += 4) {
  if (rgba[i] > 40) {
    visible++;
    if (rgba[i] > rgba[i + 2] && rgba[i] > rgba[i + 1]) reddish++;
  }
}
ok("characters take the color of the source", visible > 0 && reddish / visible > 0.95, `${reddish}/${visible} red`);

const solidRenderer = new FrameRenderer({
  layout: solveLayout({ width: 320, height: 180, cols: 40, advanceRatio: font.advanceRatio, lineHeight: 1, fontFamily: font.family }),
  bg: "#000000",
  fg: "#00ff00",
  colorMode: "solid",
});
const solid = solidRenderer.render(new Array(solidRenderer.layout.rows).fill("#".repeat(40)));
let greenPixels = 0;
for (let i = 0; i < solid.length; i += 4) {
  if (solid[i + 1] > 200 && solid[i] < 60) greenPixels++;
}
ok("solid mode paints the exact fill color", greenPixels > 100, `${greenPixels} green pixels`);

/* ----------------------------------------------------------- end to end */
section("end to end");
const clip = join(work, "clip.mp4");
execFileSync("ffmpeg", [
  "-y", "-hide_banner", "-loglevel", "error",
  "-f", "lavfi", "-i", "testsrc2=s=320x240:d=1:r=12",
  "-f", "lavfi", "-i", "sine=frequency=300:duration=1",
  "-shortest", "-c:v", "libx264", "-crf", "28", "-pix_fmt", "yuv420p", "-c:a", "aac", clip,
]);

function pngSize(buffer: Buffer) {
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

const settings = { ...DEFAULT_SETTINGS, cols: 64, width: 3840, height: 2160, font: font.family };
const still = await renderStill(clip, settings, 0.4);
const size = pngSize(still);
eq("still is exactly 3840 px wide", size.width, 3840);
eq("still is exactly 2160 px tall", size.height, 2160);

const autoHeight = await renderStill(clip, { ...DEFAULT_SETTINGS, cols: 80, width: 640, font: font.family }, 0);
eq("height follows the source aspect when omitted", pngSize(autoHeight).height, 480);

const video = await renderVideo({
  input: clip,
  output: join(work, "out.mp4"),
  settings: { ...DEFAULT_SETTINGS, cols: 64, width: 640, font: font.family, crf: 30 },
  format: "mp4",
});
eq("video renders the whole source", video.frames, 12);

const probed = execFileSync("ffprobe", [
  "-v", "error", "-select_streams", "v:0",
  "-show_entries", "stream=width,height,nb_frames",
  "-of", "csv=p=0", join(work, "out.mp4"),
]).toString().trim();
eq("encoded video keeps the exact size and frame count", probed, "640,480,12");

const streams = execFileSync("ffprobe", [
  "-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", join(work, "out.mp4"),
]).toString().trim().split("\n");
ok("audio survives into the mp4", streams.includes("audio"), streams.join(","));

writeFileSync(join(work, "keep.txt"), "scratch kept for inspection");

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.log(`scratch kept for inspection: ${work}`);
} else {
  const { rmSync } = await import("node:fs");
  rmSync(work, { recursive: true, force: true });
}
process.exit(failures === 0 ? 0 : 1);
