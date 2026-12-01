/**
 * ffmpeg side: probing a source and pulling frames down to the sampling grid.
 *
 * The sampling grid is exactly cols x rows, one pixel per character cell, so
 * the ASCII mapping never has to interpolate anything. `flags=area` makes
 * ffmpeg do the downscale with proper area averaging, which keeps thin lines
 * from aliasing away on high resolution sources.
 */

import { spawn } from "node:child_process";

export type Fit = "contain" | "cover" | "stretch";

const probeCache = new Map<string, { stamp: string; value: Probe }>();

export type Probe = {
  width: number;
  height: number;
  duration: number;
  fps: number;
  hasAudio: boolean;
  /** a single frame: an image, not a clip */
  still: boolean;
  format: string;
  codec: string;
};

function run(bin: string, args: string[]): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    proc.stdout.on("data", (chunk) => out.push(chunk));
    proc.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) =>
      resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: err }),
    );
  });
}

function parseRate(value: string | undefined): number {
  if (!value) return 0;
  const [num, den] = value.split("/").map(Number);
  if (!den) return Number(value) || 0;
  return num / den;
}

export async function probe(file: string): Promise<Probe> {
  const { statSync } = await import("node:fs");
  let stamp = "";
  try {
    const s = statSync(file);
    stamp = `${s.size}:${s.mtimeMs}`;
  } catch {
    /* let ffprobe report it */
  }
  const cached = probeCache.get(file);
  if (cached && cached.stamp === stamp) return cached.value;

  const { code, stdout, stderr } = await run("ffprobe", [
    "-v",
    "error",
    "-show_format",
    "-show_streams",
    "-of",
    "json",
    file,
  ]);

  if (code !== 0) {
    throw new Error(`ffprobe failed: ${stderr.trim().split("\n")[0] ?? "unknown error"}`);
  }

  const data = JSON.parse(stdout.toString()) as any;
  const streams: any[] = data.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  if (!video) throw new Error("The file has no video stream.");

  const duration =
    Number(data.format?.duration) ||
    Number(video.duration) ||
    0;

  const fps =
    parseRate(video.avg_frame_rate) ||
    parseRate(video.r_frame_rate) ||
    25;

  const value: Probe = {
    width: Number(video.width) || 0,
    height: Number(video.height) || 0,
    duration,
    fps: Math.min(120, Math.max(1, Number(fps.toFixed(3)))),
    hasAudio: streams.some((s) => s.codec_type === "audio"),
    // a still image reports one frame worth of duration, not zero
    still: !(duration > 0.1),
    format: String(data.format?.format_name ?? ""),
    codec: String(video.codec_name ?? ""),
  };

  probeCache.set(file, { stamp, value });
  return value;
}

/** The ffmpeg filter that lands the source on exactly cols x rows. */
export function sampleFilter(cols: number, rows: number, fit: Fit): string {
  const base = `scale=${cols}:${rows}:flags=area`;
  if (fit === "stretch") return base;
  if (fit === "cover") {
    return `${base}:force_original_aspect_ratio=increase,crop=${cols}:${rows}`;
  }
  return `${base}:force_original_aspect_ratio=decrease,pad=${cols}:${rows}:(ow-iw)/2:(oh-ih)/2:color=black`;
}

export type SampleOptions = {
  cols: number;
  rows: number;
  fit: Fit;
  /** seconds into the video for the still */
  time?: number;
  fps?: number;
  /**
   * Sample at this pixel size instead of the character grid. Cell are not
   * square (a glyph is ~0.6em wide and one line tall), so the grid dimensions
   * are not proportional to the frame: sampling at cols x rows squashes the
   * picture. Overlay mode samples at the output size and derives the grid by
   * averaging each cell rectangle.
   */
  picture?: { width: number; height: number };
  /** legacy integer supersample, kept for ink mode */
  scale?: number;
  /** how many seconds to read, for a bounded scrub preview */
  limit?: number;
  signal?: AbortSignal;
};

/**
 * Averages each cell rectangle of a picture down to the character grid.
 *
 * Cells are wider than a glyph and taller than a line, and neither dimension is
 * guaranteed to divide evenly, so this walks the real pixel rectangle instead of
 * assuming square blocks. That is what keeps the ASCII grid aligned with the
 * picture behind it.
 */
export function gridAverage(
  source: Uint8Array,
  width: number,
  height: number,
  cols: number,
  rows: number,
): Uint8Array {
  const out = new Uint8Array(cols * rows * 4);

  for (let y = 0; y < rows; y++) {
    const y0 = Math.floor((y * height) / rows);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / rows));
    for (let x = 0; x < cols; x++) {
      const x0 = Math.floor((x * width) / cols);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / cols));

      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = y0; sy < y1 && sy < height; sy++) {
        let i = (sy * width + x0) * 4;
        for (let sx = x0; sx < x1 && sx < width; sx++) {
          r += source[i];
          g += source[i + 1];
          b += source[i + 2];
          a += source[i + 3];
          i += 4;
          count++;
        }
      }

      if (count === 0) continue;
      const o = (y * cols + x) * 4;
      out[o] = r / count;
      out[o + 1] = g / count;
      out[o + 2] = b / count;
      out[o + 3] = a / count;
    }
  }

  return out;
}

/** Integer-block variant, used when the sample is already the grid. */
export function downsampleRGBA(
  source: Uint8Array,
  width: number,
  height: number,
  scale: number,
): Uint8Array {
  if (scale <= 1) return source;
  return gridAverage(source, width, height, Math.floor(width / scale), Math.floor(height / scale));
}

/** One frame of the sampling grid, RGBA, cols*rows*4 bytes. */
export async function extractFrameRGBA(file: string, opts: SampleOptions): Promise<Uint8Array> {
  const { cols, rows, fit, time = 0, scale = 1, picture } = opts;
  const width = picture ? picture.width : cols * scale;
  const height = picture ? picture.height : rows * scale;
  const frameSize = width * height * 4;

  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    // seeking to exactly 0 makes the image2 demuxer drop a still frame in some
    // formats (jpeg), so only seek when there is actually time to skip
    ...(time > 0.001 ? ["-ss", time.toFixed(3)] : []),
    "-i",
    file,
    "-frames:v",
    "1",
    "-vf",
    sampleFilter(width, height, fit),
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "pipe:1",
  ];

  const { stdout, stderr } = await run("ffmpeg", args);
  if (stdout.length < frameSize) {
    throw new Error(
      `Could not read a frame at ${time.toFixed(2)}s. ${stderr.trim().split("\n").pop() ?? ""}`.trim(),
    );
  }
  return new Uint8Array(stdout.subarray(0, frameSize));
}

/** Streams the whole source as sampling-grid frames. */
export async function* streamSampledFrames(
  file: string,
  opts: SampleOptions,
): AsyncGenerator<Uint8Array> {
  const { cols, rows, fit, fps = 30, scale = 1, picture, signal } = opts;
  const width = picture ? picture.width : cols * scale;
  const height = picture ? picture.height : rows * scale;
  const frameSize = width * height * 4;

  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    file,
    "-vf",
    `${sampleFilter(width, height, fit)},fps=${fps}`,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "pipe:1",
  ];

  const proc = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  proc.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 8000) stderr = stderr.slice(-4000);
  });

  const closed = new Promise<number>((resolve) => proc.on("close", (c) => resolve(c ?? 1)));
  const onAbort = () => proc.kill("SIGKILL");
  signal?.addEventListener("abort", onAbort);

  let pending = Buffer.alloc(0);

  try {
    for await (const chunk of proc.stdout as AsyncIterable<Buffer>) {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      while (pending.length >= frameSize) {
        yield new Uint8Array(pending.subarray(0, frameSize));
        pending = pending.subarray(frameSize);
      }
    }

    const code = await closed;
    if (code !== 0) {
      const last = stderr.trim().split("\n").pop();
      throw new Error(`ffmpeg stopped decoding${last ? `: ${last}` : ""}`);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!proc.killed) proc.kill("SIGKILL");
  }
}
