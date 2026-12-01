/**
 * Pixel-exact layout solving, plus the monospace-coverage check.
 *
 * ascii-studio derives the row count from a hardcoded 0.44 font ratio and then
 * lets the canvas be whatever size the glyphs happen to produce. We invert it:
 * the target width and column count are given, so the font size is forced, and
 * the row count absorbs the remainder so the height lands exactly.
 */

import { createCanvas } from "@napi-rs/canvas";

export type Layout = {
  width: number;
  height: number;
  cols: number;
  rows: number;
  fontSize: number;
  charWidth: number;
  lineHeightPx: number;
  fontFamily: string;
};

export type SolveInput = {
  width: number;
  height: number;
  cols: number;
  advanceRatio: number;
  /** line box height as a multiple of the font size */
  lineHeight: number;
  fontFamily: string;
};

const measuring = createCanvas(8, 8);

function measureAdvance(fontFamily: string, fontSize: number): number {
  const ctx = measuring.getContext("2d");
  ctx.font = `${fontSize}px "${fontFamily}"`;
  return ctx.measureText("M").width;
}

/**
 * Solves cols x rows x fontSize so that `cols * charWidth === width` and
 * `rows * lineHeightPx === height`, to floating point precision.
 */
export function solveLayout(input: SolveInput): Layout {
  const width = Math.max(1, Math.round(input.width));
  const height = Math.max(1, Math.round(input.height));
  const cols = Math.max(1, Math.round(input.cols));

  const charWidth = width / cols;
  let fontSize = charWidth / input.advanceRatio;

  // One Newton step: hinting and metric rounding can push the advance slightly
  // off the linear estimate, so measure the real thing at the real size.
  for (let i = 0; i < 2; i++) {
    const measured = measureAdvance(input.fontFamily, fontSize);
    if (!Number.isFinite(measured) || measured <= 0) break;
    const error = charWidth - measured;
    if (Math.abs(error) < 0.01) break;
    fontSize = (fontSize * charWidth) / measured;
  }

  const naturalLine = fontSize * (input.lineHeight > 0 ? input.lineHeight : 1);
  const rows = Math.max(1, Math.round(height / naturalLine));
  const lineHeightPx = height / rows;

  return {
    width,
    height,
    cols,
    rows,
    fontSize,
    charWidth,
    lineHeightPx,
    fontFamily: input.fontFamily,
  };
}

/**
 * Characters whose advance differs from the font's own monospace advance will
 * break column alignment, because the glyph comes from a fallback face.
 * Characters that the face does not contain at all render as a tofu box, which
 * keeps the advance but loses the shape. Both are worth knowing before you
 * render 900 frames, so we check the raster too: a missing glyph is
 * byte-identical to the raster of a private-use codepoint, which is always
 * missing.
 */
export type RampDiagnosis = {
  /** not in the face and drawn as a tofu box */
  missing: string[];
  /** drawn from a fallback face with a different advance, so columns drift */
  drifting: string[];
};

const PROBE = 48;

export function diagnoseRamp(fontFamily: string, ramp: string): RampDiagnosis {
  const ctx = measuring.getContext("2d");
  ctx.font = `100px "${fontFamily}"`;
  const reference = ctx.measureText("M").width;

  const res = 2;
  const canvas = createCanvas(PROBE * res, PROBE * res);
  const cctx = canvas.getContext("2d");

  const raster = (ch: string): Uint8Array => {
    cctx.setTransform(1, 0, 0, 1, 0, 0);
    cctx.clearRect(0, 0, PROBE * res, PROBE * res);
    cctx.font = `${28 * res}px "${fontFamily}"`;
    cctx.textBaseline = "middle";
    cctx.textAlign = "left";
    cctx.fillStyle = "#fff";
    cctx.fillText(ch, 4 * res, (PROBE / 2) * res);
    return new Uint8Array(cctx.getImageData(0, 0, PROBE * res, PROBE * res).data);
  };

  const notdef = raster("\uE000");
  const sameAsTofu = (data: Uint8Array) => {
    let diff = 0;
    for (let i = 3; i < data.length; i += 4) {
      if (Math.abs(data[i] - notdef[i]) > 8 && ++diff > 2) return false;
    }
    return true;
  };

  const missing: string[] = [];
  const drifting: string[] = [];
  const seen = new Set<string>();

  for (const glyph of ramp) {
    if (glyph === " " || seen.has(glyph)) continue;
    seen.add(glyph);

    const width = ctx.measureText(glyph).width;
    if (Math.abs(width - reference) > reference * 0.02) drifting.push(glyph);
    else if (sameAsTofu(raster(glyph))) missing.push(glyph);
  }

  return { missing, drifting };
}

/** Backwards compatible summary: every glyph that will not look like the rest. */
export function checkRampCoverage(fontFamily: string, ramp: string): string[] {
  const { missing, drifting } = diagnoseRamp(fontFamily, ramp);
  return [...missing, ...drifting];
}

/** Computes the output height that preserves the source aspect ratio, even-sized. */
export function heightForAspect(width: number, srcWidth: number, srcHeight: number): number {
  const raw = Math.round((width * srcHeight) / srcWidth);
  return Math.max(2, raw % 2 === 0 ? raw : raw + 1);
}

/** Rounds to an even value, which every h264/yuv420p encoder wants. */
export function even(value: number): number {
  const n = Math.max(2, Math.round(value));
  return n % 2 === 0 ? n : n + 1;
}
