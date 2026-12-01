/**
 * The orchestration layer: settings in, pixels out.
 *
 * One code path for stills and one for video, both sharing the same layout
 * solve, the same sampler and the same renderer, so a preview frame is byte
 * identical to the corresponding frame of the exported video.
 */

import { even, heightForAspect, solveLayout, type Layout } from "./layout.ts";
import { pickFont, type FontInfo } from "./fonts.ts";
import { buildCoverageLut, rowsFromRGBA, rowsWithLut, resolveRamp } from "./ramp.ts";
import { FrameRenderer, rampCoverage, type ColorMode } from "./render.ts";
import { extractFrameRGBA, gridAverage, probe, streamSampledFrames, type Fit, type Probe } from "./extract.ts";
import { createEncoder, type Format } from "./encode.ts";

export type Settings = {
  cols: number;
  width?: number;
  height?: number;
  fps?: number;
  fit: Fit;
  lineHeight: number;
  font: string;
  ramp: string;
  threshold: number;
  gamma: number;
  invert: boolean;
  colorMode: ColorMode;
  fg: string;
  bg: string;
  tint: number;
  /** compensate each glyph's ink coverage so the cell average matches the source */
  compensate: boolean;
  /** 0 = ink only, 0..1 = paint the frame behind the glyphs at this opacity */
  overlayDim: number;
  overlayBoost: number;
  /** paper colour; empty disables paper mode (real ASCII on a light page) */
  paper: string;
  crf: number;
};

export const DEFAULT_SETTINGS: Settings = {
  // 1920 / 700 puts a cell at ~2.7px, where the character grid stops reading as
  // a lattice and starts behaving like fine grain. See README.
  cols: 700,
  width: 1920,
  fit: "contain",
  lineHeight: 1,
  font: "",
  ramp: "",
  threshold: 0,
  gamma: 1.3,
  invert: false,
  colorMode: "source",
  fg: "#e8e8e8",
  bg: "#0a0a0a",
  tint: 0,
  compensate: true,
  overlayDim: 1.0,
  overlayBoost: 1.08,
  paper: "",
  crf: 20,
};

export function resolveFont(settings: Settings): FontInfo {
  return pickFont(settings.font || undefined);
}

export function buildLayout(settings: Settings, srcWidth: number, srcHeight: number): { layout: Layout; font: FontInfo } {
  const font = resolveFont(settings);
  const width = even(settings.width && settings.width > 0 ? settings.width : 1920);
  const height = even(
    settings.height && settings.height > 0
      ? settings.height
      : heightForAspect(width, srcWidth || 16, srcHeight || 9),
  );

  const layout = solveLayout({
    width,
    height,
    cols: settings.cols,
    advanceRatio: font.advanceRatio,
    lineHeight: settings.lineHeight,
    fontFamily: font.family,
  });

  return { layout, font };
}

/**
 * Real ASCII: the characters alone carry the picture, on a light page.
 *
 * On black a cell can never exceed `255 * coverage`, which caps a punctuation
 * ramp at about a quarter of the tonal range. Inverting the page is what makes
 * the full range reachable: the paper supplies white, the glyph supplies ink.
 */
export function sampleRows(
  grid: Uint8Array,
  layout: Layout,
  settings: Settings,
): string[] {
  const ramp = settings.paper ? settings.ramp : resolveRamp(settings.ramp, settings.invert);

  if (settings.paper) {
    const coverage = rampCoverage(layout, ramp);
    const lut = buildCoverageLut(coverage, true);
    return rowsWithLut(grid, layout.cols, layout.rows, ramp, settings.threshold, settings.gamma, lut);
  }

  return rowsFromRGBA(grid, layout.cols, layout.rows, {
    ramp: settings.ramp,
    threshold: settings.threshold,
    gamma: settings.gamma,
    invert: settings.invert,
  });
}

export function makeRenderer(settings: Settings, layout: Layout): FrameRenderer {
  return new FrameRenderer({
    layout,
    bg: settings.bg,
    fg: settings.fg,
    colorMode: settings.colorMode,
    tint: settings.tint,
    ramp: settings.paper ? settings.ramp : resolveRamp(settings.ramp, settings.invert),
    compensate: settings.compensate,
    paper: settings.paper || undefined,
    coverage: settings.paper ? rampCoverage(layout, settings.paper ? settings.ramp : "") : undefined,
    overlayDim: settings.overlayDim,
    overlayBoost: settings.overlayBoost,
  });
}

/** Renders a single moment of the source as a PNG at the exact target size. */
export async function renderStill(input: string, settings: Settings, time = 0): Promise<Buffer> {
  const info = await probe(input);
  const { layout } = buildLayout(settings, info.width, info.height);

  const sample = sampleSizeFor(settings, layout, true);
  const sampled = await extractFrameRGBA(input, {
    cols: layout.cols,
    rows: layout.rows,
    fit: settings.fit,
    time,
    picture: sample,
  });

  const grid = gridAverage(sampled, sample.width, sample.height, layout.cols, layout.rows);

  const rows = sampleRows(grid, layout, settings);

  const renderer = makeRenderer(settings, layout);
  const background =
    settings.overlayDim > 0 ? { data: sampled, width: sample.width, height: sample.height } : undefined;
  return renderer.toPNG(rows, grid, background);
}

/**
 * Where the source is sampled, in real pixels.
 *
 * This has to happen in pixel space, not cell space: ffmpeg would happily fit a
 * 16:9 frame into a cols x rows box as if the cells were square, which they are
 * not (a cell is ~0.6em wide and one line tall). That mismatch is what put
 * black bars inside the frame. Sampling at the output size and averaging cell
 * rectangles keeps the grid aligned with the picture behind it.
 *
 * The cap keeps the pipe between ffmpeg and the renderer reasonable at 60fps.
 */
export function sampleSizeFor(
  settings: Settings,
  layout: Layout,
  /** a still is one frame, so the pipe rate that forces the video cap does not apply */
  still = false,
): { width: number; height: number } {
  // overlay mode gets the full output resolution: sampling at anything less and
  // stretching it back is a one way trip through the blur
  const cap = still ? layout.width : settings.overlayDim > 0 ? 1920 : 1080;
  const width = Math.min(layout.width, cap);
  return { width, height: Math.max(2, Math.round((width * layout.height) / layout.width)) };
}

export type RenderResult = {
  output: string;
  frames: number;
  probe: Probe;
  layout: Layout;
};

export type Progress = (done: number, total: number, stage: string) => void;

/** Converts the whole source into an ASCII video. */
export async function renderVideo(opts: {
  input: string;
  output: string;
  settings: Settings;
  format: Format;
  onProgress?: Progress;
  signal?: AbortSignal;
  gifWidth?: number;
}): Promise<RenderResult> {
  const { input, output, settings, format, onProgress, signal } = opts;
  const info = await probe(input);
  const { layout } = buildLayout(settings, info.width, info.height);
  const fps = settings.fps && settings.fps > 0 ? settings.fps : info.fps;
  const total = Math.max(1, Math.floor(info.duration * fps));

  onProgress?.(0, total, "starting encoder");

  const encoder = createEncoder({
    output,
    width: layout.width,
    height: layout.height,
    fps,
    format,
    crf: settings.crf,
    audioSource: info.hasAudio ? input : undefined,
    gifWidth: opts.gifWidth,
  });

  const renderer = makeRenderer(settings, layout);
  const sample = sampleSizeFor(settings, layout);
  let frames = 0;

  try {
    for await (const sampled of streamSampledFrames(input, {
      cols: layout.cols,
      rows: layout.rows,
      fit: settings.fit,
      fps,
      picture: sample,
      signal,
    })) {
      if (signal?.aborted) throw new Error("aborted");

      const grid = gridAverage(sampled, sample.width, sample.height, layout.cols, layout.rows);

      const rows = sampleRows(grid, layout, settings);

      const background =
        settings.overlayDim > 0 ? { data: sampled, width: sample.width, height: sample.height } : undefined;
      await encoder.write(renderer.render(rows, grid, background));
      frames++;
      if (onProgress && (frames % 3 === 0 || frames === total)) {
        onProgress(frames, Math.max(total, frames), "rendering");
      }
    }

    if (frames === 0) throw new Error("No frames were produced from this source.");
    onProgress?.(frames, frames, "finishing");
    await encoder.finish();
  } catch (error) {
    encoder.abort();
    throw error;
  }

  onProgress?.(frames, frames, "done");
  return { output, frames, probe: info, layout };
}
