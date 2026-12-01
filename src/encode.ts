/**
 * The encoder side: raw RGBA frames in, video out.
 *
 * Frames go straight into ffmpeg's stdin, so nothing is ever written to disk
 * between the ASCII render and the encode. Audio is lifted from the original
 * source file as a second input, which is why the tool can take a webm with
 * opus and still hand you a clean mp4.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export type Format = "mp4" | "webm" | "gif";

export type EncoderOptions = {
  output: string;
  width: number;
  height: number;
  fps: number;
  format: Format;
  crf?: number;
  /** original file, used as the audio source when it has one */
  audioSource?: string;
  /** gif only: downscale to this width, because 3840px gifs are a hate crime */
  gifWidth?: number;
};

export type Encoder = {
  write(frame: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  abort(): void;
};

export function createEncoder(opts: EncoderOptions): Encoder {
  const { output, width, height, fps, format } = opts;
  const crf = opts.crf ?? 20;

  const input = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "-s",
    `${width}x${height}`,
    "-r",
    String(fps),
    "-i",
    "pipe:0",
  ];

  const args: string[] = ["-y", ...input];

  if (format === "mp4") {
    if (opts.audioSource) {
      args.push("-i", opts.audioSource, "-map", "0:v:0", "-map", "1:a:0?", "-c:a", "aac", "-b:a", "192k", "-shortest");
    }
    args.push(
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      String(crf),
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      output,
    );
  } else if (format === "webm") {
    if (opts.audioSource) {
      args.push("-i", opts.audioSource, "-map", "0:v:0", "-map", "1:a:0?", "-c:a", "libopus", "-b:a", "128k", "-shortest");
    }
    args.push(
      "-c:v",
      "libvpx-vp9",
      "-crf",
      String(Math.max(crf + 12, 30)),
      "-b:v",
      "0",
      "-row-mt",
      "1",
      "-pix_fmt",
      "yuv420p",
      output,
    );
  } else {
    const gifWidth = Math.min(opts.gifWidth ?? 800, width);
    args.push(
      "-vf",
      `scale=${gifWidth}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=256:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`,
      "-loop",
      "0",
      output,
    );
  }

  const proc: ChildProcessWithoutNullStreams = spawn("ffmpeg", args, {
    stdio: ["pipe", "ignore", "pipe"],
  });

  let stderr = "";
  proc.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 8000) stderr = stderr.slice(-4000);
  });

  const closed = new Promise<number>((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code) => resolve(code ?? 1));
  });

  let broken = false;
  proc.stdin.on("error", () => {
    broken = true;
  });

  return {
    async write(frame: Uint8Array) {
      if (broken || proc.stdin.destroyed) {
        const code = await closed.catch(() => 1);
        throw new Error(`Encoder closed early (exit ${code}). ${stderr.trim().split("\n").pop() ?? ""}`.trim());
      }
      const ok = proc.stdin.write(frame);
      if (!ok) {
        await new Promise<void>((resolve) => {
          const done = () => {
            proc.stdin.off("drain", done);
            proc.stdin.off("close", done);
            resolve();
          };
          proc.stdin.on("drain", done);
          proc.stdin.on("close", done);
        });
      }
    },

    async finish() {
      proc.stdin.end();
      const code = await closed;
      if (code !== 0) {
        const last = stderr.trim().split("\n").pop();
        throw new Error(`Encoder failed (exit ${code})${last ? `: ${last}` : ""}`);
      }
    },

    abort() {
      try {
        proc.stdin.destroy();
      } catch {
        /* already gone */
      }
      proc.kill("SIGKILL");
    },
  };
}
