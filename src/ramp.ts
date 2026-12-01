/**
 * ASCII ramp presets and the luminance -> character mapping.
 *
 * The mapping (0.299R + 0.587G + 0.114B, threshold to space, linear index into
 * the ramp) is derived from vansh-nagar/ascii-studio, MIT licensed. See NOTICE.
 * Everything around it (gamma, row arrays, exact-grid sampling) is ours.
 */

export const RAMPS: Record<string, string> = {
  // The sweet spot for photographic sources: dense enough to read as texture,
  // short enough that neighbouring cells do not jump between wildly different
  // ink coverage. The 70-glyph ramp below looks like static on real footage.
  classic: " .'`^,:;Il!i><~+_-?][}{1)(|/",
  standard:
    " .'`^,:;Il!i><~+_-?][}{1)(|/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$",
  terminal: " .:-=+*#%@",
  blocks: " ░▒▓█",
  dense: " .:!lI|1tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$",
  minimal: " .oO@",
  binary: " .01",
  matrix: " .:░▒▓█",
  braille: " ⠁⠃⠇⠧⠷⠿",
  dots: " ·•●⬤",
  stars: " .✦✧✶✷✸",
  hiragana:
    " ぁあぃいぅうぇえぉおかがきぎくぐけげこごさざしじすずせぜそぞただちぢっつづてでとなにぬねのはばぱひびぴふぶぷへべぺほぼぽまみむめもゃやゅゆょよらりるれろゎわゐゑをん",
  ascii_art: " .-~+=*#",
  half: " ..,:;+xzXYUO0@#",
};

export const DEFAULT_RAMP = RAMPS.classic;

export type SampleOptions = {
  ramp: string;
  threshold: number;
  gamma: number;
  invert: boolean;
};

export function resolveRamp(ramp: string | undefined, invert: boolean): string {
  const base = ramp && ramp.length > 1 ? ramp : DEFAULT_RAMP;
  const chars = [...base];
  return (invert ? chars.reverse() : chars).join("");
}

/**
 * Maps one RGBA buffer sampled at exactly `cols` x `rows` into rows of
 * characters. One character per pixel of the sampling grid, so the render
 * grid and the sample grid stay identical.
 */
export function rowsFromRGBA(
  data: Uint8Array | Uint8ClampedArray,
  cols: number,
  rows: number,
  opts: SampleOptions,
): string[] {
  const ramp = resolveRamp(opts.ramp, opts.invert);
  const glyphs = [...ramp];
  const last = glyphs.length - 1;
  const threshold = opts.threshold;
  const range = Math.max(1, 255 - threshold);
  const gamma = opts.gamma > 0 ? opts.gamma : 1;
  const invGamma = 1 / gamma;

  const out: string[] = new Array(rows);

  for (let y = 0; y < rows; y++) {
    let line = "";
    const rowOffset = y * cols * 4;
    for (let x = 0; x < cols; x++) {
      const i = rowOffset + x * 4;
      let lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];

      if (lum < threshold) {
        line += " ";
        continue;
      }

      if (gamma !== 1) {
        lum = 255 * Math.pow(lum / 255, invGamma);
      }

      let index = Math.floor(((lum - threshold) * last) / range);
      if (index < 0) index = 0;
      else if (index > last) index = last;
      line += glyphs[index];
    }
    out[y] = line;
  }

  return out;
}

/**
 * Picks a glyph by matching its ink coverage instead of by even index.
 *
 * On paper the cell reads `paper * (1 - coverage) + ink * coverage`, so the
 * brightness is driven by how much of the cell the glyph covers. Choosing the
 * glyph whose coverage is closest to `1 - luminance` is what makes a page of
 * characters reproduce a photograph instead of posterising it.
 *
 * A 256-entry table keeps it O(1) per cell.
 */
export function buildCoverageLut(coverage: number[], paper: boolean): Uint8Array {
  // A character ramp tops out around 36% coverage, so a literal target of
  // `1 - luminance` asks for ink no glyph can deliver and every midtone snaps to
  // the densest one. Stretching the target across the coverage the ramp actually
  // has keeps the whole image readable, at the cost of contrast it cannot give.
  let minCoverage = 0;
  let maxCoverage = 0;
  for (const value of coverage) {
    if (value < minCoverage) minCoverage = value;
    if (value > maxCoverage) maxCoverage = value;
  }
  const span = maxCoverage - minCoverage;

  const lut = new Uint8Array(256);
  for (let l = 0; l < 256; l++) {
    const raw = paper ? 1 - l / 255 : l / 255;
    const target = span > 0 ? minCoverage + raw * span : raw;
    let best = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let i = 0; i < coverage.length; i++) {
      const distance = Math.abs(coverage[i] - target);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    lut[l] = best;
  }
  return lut;
}

/** Same as rowsFromRGBA but the glyph comes from a lookup table. */
export function rowsWithLut(
  data: Uint8Array | Uint8ClampedArray,
  cols: number,
  rows: number,
  ramp: string,
  threshold: number,
  gamma: number,
  lut: Uint8Array,
): string[] {
  const glyphs = [...ramp];
  const out: string[] = new Array(rows);
  const invGamma = 1 / (gamma > 0 ? gamma : 1);

  for (let y = 0; y < rows; y++) {
    let line = "";
    const rowOffset = y * cols * 4;
    for (let x = 0; x < cols; x++) {
      const i = rowOffset + x * 4;
      let lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      if (gamma !== 1) lum = 255 * Math.pow(lum / 255, invGamma);
      if (lum < threshold) {
        line += " ";
        continue;
      }
      line += glyphs[lut[Math.max(0, Math.min(255, Math.round(lum)))]] ?? " ";
    }
    out[y] = line;
  }
  return out;
}

export function rowsToText(rows: string[]): string {
  return rows.join("\n");
}
