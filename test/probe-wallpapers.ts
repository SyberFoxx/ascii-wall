/**
 * Reads every wallpaper with the same probe the UI uses and compares it
 * against raw ffprobe output, so a wrong fps or duration shows up before it
 * silently becomes a wrong render.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { probe } from "../src/extract.ts";

const dir = process.argv[2] ?? "/home/ramses/Pictures/Wallpapers";
const files = readdirSync(dir)
  .filter((f) => /\.(mp4|webm|mkv|mov|gif)$/i.test(f))
  .map((f) => join(dir, f))
  .sort();

type Truth = { width: number; height: number; fps: number; duration: number; audio: boolean };

function truth(file: string): Truth {
  const json = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", file]).toString(),
  );
  const v = json.streams.find((s: any) => s.codec_type === "video");
  const [n, d] = String(v.avg_frame_rate ?? "0/1").split("/").map(Number);
  return {
    width: Number(v.width),
    height: Number(v.height),
    fps: d ? n / d : n,
    duration: Number(json.format.duration),
    audio: json.streams.some((s: any) => s.codec_type === "audio"),
  };
}

let failures = 0;
const rows: string[] = [];

for (const file of files) {
  const t = truth(file);
  let p;
  try {
    p = await probe(file);
  } catch (error) {
    failures++;
    rows.push(`FAIL  ${file.split("/").pop()}  ${(error as Error).message}`);
    continue;
  }

  const problems: string[] = [];
  if (p.width !== t.width || p.height !== t.height) problems.push(`size ${p.width}x${p.height} vs ${t.width}x${t.height}`);
  if (Math.abs(p.fps - t.fps) > 0.05) problems.push(`fps ${p.fps} vs ${t.fps.toFixed(3)}`);
  if (Math.abs(p.duration - t.duration) > 0.15) problems.push(`dur ${p.duration.toFixed(2)} vs ${t.duration.toFixed(2)}`);
  if (p.hasAudio !== t.audio) problems.push(`audio ${p.hasAudio} vs ${t.audio}`);
  if (p.duration <= 0) problems.push("no duration");

  if (problems.length) {
    failures++;
    rows.push(`FAIL  ${file.split("/").pop()}\n        ${problems.join(" | ")}`);
  } else {
    const frames = Math.floor(p.duration * p.fps);
    rows.push(
      `ok    ${file.split("/").pop().padEnd(52)} ${p.width}x${p.height} ${p.fps.toFixed(0)}fps ${p.duration.toFixed(2).padStart(6)}s ${String(frames).padStart(5)} frames${p.hasAudio ? " +audio" : ""}`,
    );
  }
}

console.log(rows.join("\n"));
console.log(`\n${files.length - failures}/${files.length} files read correctly`);
process.exit(failures ? 1 : 0);
