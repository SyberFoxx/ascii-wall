/**
 * Turns rows of characters into pixels: exact size, real per-character color.
 *
 * The color path is the interesting one. Instead of setting a fill color per
 * glyph (ten thousand fillText calls and one color per cell), we draw the whole
 * text once as a white alpha mask, then punch that mask out of the smoothly
 * upscaled source frame with `destination-in`. Every character inherits the
 * color of the pixels it covers, alignment is automatic, and the cost is one
 * fillText per row instead of one per glyph.
 */

import { createCanvas, type Canvas } from "@napi-rs/canvas";
import type { Layout } from "./layout.ts";

export type ColorMode = "source" | "solid";

export type Style = {
  layout: Layout;
  bg: string;
  fg: string;
  colorMode: ColorMode;
  /** blend the sampled color toward `fg`; 0 = raw source, 1 = solid fg */
  tint?: number;
  /** the resolved ramp, needed to know each cell's ink coverage */
  ramp?: string;
  /**
   * Ink coverage compensation. Every glyph covers only part of its cell, so a
   * cell is always darker than the pixels it represents. This divides the
   * sampled color by the glyph's coverage, so the *average* of the cell matches
   * the source and the frame reads like the video instead of like ASCII art.
   *
   * Only meaningful for ramps that reach high coverage. A punctuation ramp tops
   * out near 20%, and no amount of boosting can make 20% of 255 equal 255.
   */
  compensate?: boolean;
  /**
   * Overlay mode. Ink alone caps a cell at 255 * coverage, so any ramp below
   * full coverage can never reproduce a bright pixel: a 20% glyph tops out at
   * 51/255 no matter what gamma says. Here the sampled frame is painted as the
   * cell background at `overlayDim` and the glyphs on top at `overlayBoost`, so
   * the background supplies the light the glyph cannot cover and the two blend
   * to the source color. The characters stay visible as a texture on top of it.
   * 0 disables it.
   */
  overlayDim?: number;
  overlayBoost?: number;
  /**
   * Paper mode: draw dark glyphs on a light page instead of light glyphs on a
   * dark one. This is the classic ASCII model, and the only one where a cell can
   * reach full brightness: a space is the paper, a solid glyph is the ink, so
   * the coverage range spans the whole tonal scale instead of a third of it.
   * Empty disables it. The value is the paper colour.
   */
  paper?: string;
  /** ink coverage per ramp index, measured once by the engine */
  coverage?: number[];
};

function clampByte(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : value;
}

function parseHex(color: string): [number, number, number] {
  const hex = color.replace("#", "").trim();
  if (hex.length === 3) {
    return [parseInt(hex[0] + hex[0], 16), parseInt(hex[1] + hex[1], 16), parseInt(hex[2] + hex[2], 16)];
  }
  if (hex.length >= 6) {
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  }
  return [0, 0, 0];
}

/** Ink coverage of each glyph, indexed by its position in the ramp. */
export function rampCoverage(layout: Layout, ramp: string): number[] {
  const reference = 64;
  const scale = reference / layout.fontSize;
  const cellW = Math.max(2, Math.round(layout.charWidth * scale));
  const cellH = Math.max(2, Math.round(layout.lineHeightPx * scale));

  const canvas = createCanvas(cellW, cellH);
  const ctx = canvas.getContext("2d");
  ctx.font = `${reference}px "${layout.fontFamily}"`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillStyle = "#fff";

  return [...ramp].map((glyph) => {
    if (glyph === " ") return 0;
    ctx.clearRect(0, 0, cellW, cellH);
    ctx.fillText(glyph, 0, cellH / 2);
    const pixels = ctx.getImageData(0, 0, cellW, cellH).data;
    let ink = 0;
    for (let i = 3; i < pixels.length; i += 4) ink += pixels[i];
    return ink / (255 * cellW * cellH);
  });
}

export class FrameRenderer {
  readonly layout: Layout;
  private canvas: Canvas;
  private ctx: any;
  private mask: Canvas;
  private maskCtx: any;
  private tint: Canvas;
  private tintCtx: any;
  private tiny: Canvas;
  private tinyCtx: any;
  private imageData: any = null;
  private style: Style;
  private coverage = new Map<string, number>();
  private rampChars = "";
  private paperCoverage: Map<string, number> | null = null;
  private bgRGB: [number, number, number];
  private back: Canvas | null = null;
  private backCtx: any = null;
  private backData: any = null;
  private backW = 0;
  private backH = 0;
  private glyph: Canvas | null = null;
  private glyphCtx: any = null;
  private glyphData: any = null;
  private glyphW = 0;
  private glyphH = 0;
  private boosted: Uint8Array | null = null;

  constructor(style: Style) {
    this.style = style;
    this.layout = style.layout;
    const { width, height, cols, rows } = style.layout;
    this.bgRGB = parseHex(style.bg);

    this.canvas = createCanvas(width, height);
    this.ctx = this.canvas.getContext("2d");

    this.mask = createCanvas(width, height);
    this.maskCtx = this.mask.getContext("2d");

    this.tint = createCanvas(width, height);
    this.tintCtx = this.tint.getContext("2d");
    this.tintCtx.imageSmoothingEnabled = true;
    this.tintCtx.imageSmoothingQuality = "high";

    this.tiny = createCanvas(cols, rows);
    this.tinyCtx = this.tiny.getContext("2d");

    this.applyFont(this.ctx);
    this.applyFont(this.maskCtx);

    this.rampChars = style.ramp ?? "";
    if (style.ramp) this.measureCoverage(style.ramp);
  }

  /**
   * Renders every glyph once into an oversized cell and records how much of the
   * cell its ink actually covers. Coverage is scale invariant, so measuring at
   * 64px is stable and stays valid at any output size.
   */
  private measureCoverage(ramp: string) {
    const { charWidth, lineHeightPx, fontSize, fontFamily } = this.layout;
    const reference = 64;
    const scale = reference / fontSize;
    const cellW = Math.max(2, Math.round(charWidth * scale));
    const cellH = Math.max(2, Math.round(lineHeightPx * scale));

    const canvas = createCanvas(cellW, cellH);
    const ctx = canvas.getContext("2d");
    ctx.font = `${reference}px "${fontFamily}"`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillStyle = "#fff";

    for (const glyph of new Set(ramp)) {
      if (glyph === " ") {
        this.coverage.set(glyph, 0);
        continue;
      }
      ctx.clearRect(0, 0, cellW, cellH);
      ctx.fillText(glyph, 0, cellH / 2);
      const pixels = ctx.getImageData(0, 0, cellW, cellH).data;
      let ink = 0;
      for (let i = 3; i < pixels.length; i += 4) ink += pixels[i];
      this.coverage.set(glyph, ink / (255 * cellW * cellH));
    }
  }

  private applyFont(ctx: any) {
    const { fontSize, fontFamily } = this.layout;
    ctx.font = `${fontSize}px "${fontFamily}"`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
  }

  /** Draws one frame. `source` is the character-grid RGBA, required for colorMode "source". */
  render(
    rows: string[],
    source?: Uint8Array,
    background?: { data: Uint8Array; width: number; height: number },
  ): Buffer {
    const { width, height, cols, lineHeightPx } = this.layout;
    const { bg, fg, colorMode } = this.style;

    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    if (colorMode === "solid" || !source) {
      this.applyFont(ctx);
      ctx.fillStyle = fg;
      this.drawText(ctx, rows, lineHeightPx);
      return this.canvas.data();
    }

    if (this.style.paper) return this.renderOnPaper(rows, source);

    const maskCtx = this.maskCtx;
    maskCtx.setTransform(1, 0, 0, 1, 0, 0);
    maskCtx.globalCompositeOperation = "source-over";
    maskCtx.clearRect(0, 0, width, height);
    maskCtx.fillStyle = "#fff";
    this.drawText(maskCtx, rows, lineHeightPx);

    const overlayDim = this.style.overlayDim ?? 0;
    const overlayBoost = Math.max(1, this.style.overlayBoost ?? 1.22);
    const useOverlay = overlayDim > 0;

    if (!this.imageData) {
      this.imageData = this.tinyCtx.createImageData(cols, this.layout.rows);
    }
    this.imageData.data.set(source);
    if (this.style.compensate && !useOverlay && this.coverage.size > 0) {
      this.compensateCoverage(rows);
    }
    if (useOverlay && !background) this.boostGrid(overlayBoost);
    this.tinyCtx.putImageData(this.imageData, 0, 0);

    // the supersampled frame, when there is one, is what carries the picture:
    // the character grid is far too coarse to be a background
    let picture: Canvas = this.tiny;
    let glyphSource: Canvas = this.tiny;
    if (background && this.prepareBackground(background)) {
      picture = this.back as Canvas;
      // the glyphs take their colour from the same pixels they sit on, so the
      // characters stay crisp instead of being a blurred upscale of the grid
      if (this.prepareGlyphs(background, rows, source, overlayDim)) glyphSource = this.glyph as Canvas;
    }

    if (useOverlay) {
      ctx.globalAlpha = Math.min(1, overlayDim);
      ctx.drawImage(picture, 0, 0, width, height);
      ctx.globalAlpha = 1;
    }

    const tintCtx = this.tintCtx;
    tintCtx.globalCompositeOperation = "source-over";
    tintCtx.globalAlpha = 1;
    tintCtx.clearRect(0, 0, width, height);
    tintCtx.drawImage(glyphSource, 0, 0, width, height);

    const tint = this.style.tint ?? 0;
    if (tint > 0) {
      tintCtx.globalAlpha = tint;
      tintCtx.globalCompositeOperation = "source-atop";
      tintCtx.fillStyle = fg;
      tintCtx.fillRect(0, 0, width, height);
      tintCtx.globalAlpha = 1;
    }

    tintCtx.globalCompositeOperation = "destination-in";
    tintCtx.drawImage(this.mask, 0, 0);
    tintCtx.globalCompositeOperation = "source-over";

    ctx.drawImage(this.tint, 0, 0);
    return this.canvas.data();
  }

  /**
   * Brightens the grid for overlay mode without clipping a channel on its own.
   * Scaling every channel by the same factor keeps the hue; a plain additive
   * boost saturates the tallest channel first and drags colours toward magenta.
   */
  /**
   * Dark ink on a light page. The cell reads `paper*(1-c) + ink*c`, so solving
   * `ink = (source - paper*(1-c)) / c` per channel makes the cell average the
   * source exactly, with no background image anywhere: every bit of the picture
   * comes from the characters.
   */
  private renderOnPaper(rows: string[], source: Uint8Array): Buffer {
    const { width, height, cols, lineHeightPx, rows: rowCount } = this.layout;
    const paper = parseHex(this.style.paper as string);

    const ctx = this.ctx;
    ctx.fillStyle = this.style.paper as string;
    ctx.fillRect(0, 0, width, height);

    const maskCtx = this.maskCtx;
    maskCtx.setTransform(1, 0, 0, 1, 0, 0);
    maskCtx.globalCompositeOperation = "source-over";
    maskCtx.clearRect(0, 0, width, height);
    maskCtx.fillStyle = "#fff";
    this.drawText(maskCtx, rows, lineHeightPx);

    if (!this.imageData) {
      this.imageData = this.tinyCtx.createImageData(cols, rowCount);
    }
    const ink = this.imageData.data;

    if (!this.paperCoverage) {
      this.paperCoverage = new Map();
      (this.style.coverage ?? []).forEach((value, index) => {
        const glyph = this.rampChars[index];
        if (glyph !== undefined) this.paperCoverage!.set(glyph, value);
      });
    }
    const coverage = this.paperCoverage;

    for (let y = 0; y < rowCount; y++) {
      const line = rows[y];
      for (let x = 0; x < cols; x++) {
        const o = (y * cols + x) * 4;
        const glyph = line ? line[x] : " ";
        const c = coverage.get(glyph) ?? 0;
        if (c < 0.015) {
          ink[o + 3] = 0;
          continue;
        }
        for (let ch = 0; ch < 3; ch++) {
          ink[o + ch] = clampByte((source[o + ch] - paper[ch] * (1 - c)) / c);
        }
        ink[o + 3] = 255;
      }
    }

    this.tinyCtx.putImageData(this.imageData, 0, 0);

    const tintCtx = this.tintCtx;
    tintCtx.globalCompositeOperation = "source-over";
    tintCtx.globalAlpha = 1;
    tintCtx.clearRect(0, 0, width, height);
    tintCtx.drawImage(this.tiny, 0, 0, width, height);
    tintCtx.globalCompositeOperation = "destination-in";
    tintCtx.drawImage(this.mask, 0, 0);
    tintCtx.globalCompositeOperation = "source-over";

    ctx.drawImage(this.tint, 0, 0);
    return this.canvas.data();
  }

  private boostGrid(boost: number) {
    if (boost <= 1) return;
    const data = this.imageData.data;
    for (let i = 0; i < data.length; i += 4) {
      const peak = Math.max(data[i], data[i + 1], data[i + 2], 1);
      const k = Math.min(boost, 255 / peak);
      if (k === 1) continue;
      data[i] = clampByte(data[i] * k);
      data[i + 1] = clampByte(data[i + 1] * k);
      data[i + 2] = clampByte(data[i + 2] * k);
    }
  }

  /**
   * Solves, per cell, the glyph color that makes the cell average equal the
   * source pixel:
   *
   *   average = glyph * coverage + bg * (1 - coverage)
   *   glyph   = bg + (average - bg) / coverage
   *
   * Without this, every cell is darker than the frame it represents, which is
   * exactly what makes an ASCII render read as "ASCII" from across the room.
   */
  private compensateCoverage(rows: string[]) {
    const data = this.imageData.data;
    const { cols, rows: rowCount } = this.layout;
    const [bgR, bgG, bgB] = this.bgRGB;
    const minCoverage = 0.045;

    for (let y = 0; y < rowCount; y++) {
      const line = rows[y];
      if (!line) continue;
      const rowOffset = y * cols * 4;
      for (let x = 0; x < cols; x++) {
        const i = rowOffset + x * 4;
        const coverage = this.coverage.get(line[x]) ?? 0;
        if (coverage < minCoverage) continue;
        const k = 1 / coverage;
        data[i] = clampByte(bgR + (data[i] - bgR) * k);
        data[i + 1] = clampByte(bgG + (data[i + 1] - bgG) * k);
        data[i + 2] = clampByte(bgB + (data[i + 2] - bgB) * k);
      }
    }
  }

  /**
   * Builds the glyph layer so that every cell averages back to the source:
   *
   *   average = coverage * glyph + (1 - coverage) * dim * source
   *   glyph   = source * (dim + (1 - dim) / coverage)
   *
   * A fixed boost cannot be neutral: it is too strong where the glyph is dense
   * and too weak where it is thin, so every cell drifts off the original tone and
   * the whole frame reads as a haze. Deriving the factor from each cell's real
   * ink coverage keeps the average on the source while the glyph stays brighter
   * than the background, which is what makes the characters visible at all.
   *
   * The factor is capped at 255/peak per cell, so a bright cell never clips one
   * channel alone and drags its hue.
   */
  private prepareGlyphs(
    background: { data: Uint8Array; width: number; height: number },
    rows: string[],
    grid: Uint8Array,
    dim: number,
  ): boolean {
    if (background.width < 2 || background.height < 2) return false;
    if (!this.glyph || this.glyphW !== background.width || this.glyphH !== background.height) {
      this.glyph = createCanvas(background.width, background.height);
      this.glyphCtx = this.glyph.getContext("2d");
      this.glyphData = this.glyphCtx.createImageData(background.width, background.height);
      this.glyphW = background.width;
      this.glyphH = background.height;
      this.boosted = new Uint8Array(this.glyphData.data.length);
    }
    if (!this.boosted || this.boosted.length !== background.data.length) return false;

    const out = this.boosted;
    const src = background.data;
    const { cols, rows: rowCount } = this.layout;
    const width = background.width;
    const height = background.height;

    for (let cy = 0; cy < rowCount; cy++) {
      const line = rows[cy];
      const y0 = Math.floor((cy * height) / rowCount);
      const y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * height) / rowCount));

      for (let cx = 0; cx < cols; cx++) {
        const glyph = line ? line[cx] : " ";
        const coverage = this.coverage.get(glyph) ?? 0;

        const x0 = Math.floor((cx * width) / cols);
        const x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * width) / cols));

        // the cap has to come from the real pixels, not the cell average: a
        // highlight inside the cell would clip on its own and shift the hue
        let realPeak = 1;
        for (let y = y0; y < y1; y++) {
          let i = (y * width + x0) * 4;
          for (let x = x0; x < x1; x++) {
            const p = Math.max(src[i], src[i + 1], src[i + 2]);
            if (p > realPeak) realPeak = p;
            i += 4;
          }
        }

        // capped: a thin glyph would need a huge factor to hit the source
        // average, and the result is a bright speck in the shadows
        const wanted = coverage > 0.02 ? dim + (1 - dim) / coverage : 1;
        const k = Math.min(wanted, 1.12, 255 / realPeak);

        for (let y = y0; y < y1; y++) {
          let i = (y * width + x0) * 4;
          for (let x = x0; x < x1; x++) {
            out[i] = src[i] * k;
            out[i + 1] = src[i + 1] * k;
            out[i + 2] = src[i + 2] * k;
            out[i + 3] = src[i + 3];
            i += 4;
          }
        }
      }
    }

    this.glyphData.data.set(out);
    this.glyphCtx.putImageData(this.glyphData, 0, 0);
    return true;
  }

  private prepareBackground(background: { data: Uint8Array; width: number; height: number }): boolean {
    if (background.width < 2 || background.height < 2) return false;
    if (!this.back || this.backW !== background.width || this.backH !== background.height) {
      this.back = createCanvas(background.width, background.height);
      this.backCtx = this.back.getContext("2d");
      this.backData = this.backCtx.createImageData(background.width, background.height);
      this.backW = background.width;
      this.backH = background.height;
    }
    if (this.backData.data.length !== background.data.length) return false;
    this.backData.data.set(background.data);
    this.backCtx.putImageData(this.backData, 0, 0);
    return true;
  }

  private drawText(ctx: any, rows: string[], lineHeightPx: number) {
    const half = lineHeightPx / 2;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      ctx.fillText(row, 0, i * lineHeightPx + half);
    }
  }

  async toPNG(
    rows: string[],
    source?: Uint8Array,
    background?: { data: Uint8Array; width: number; height: number },
  ): Promise<Buffer> {
    this.render(rows, source, background);
    return this.canvas.encode("png");
  }
}
