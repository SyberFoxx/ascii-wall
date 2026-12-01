/**
 * Local server: one HTML page plus the engine, nothing else.
 *
 * The page never re-implements the ASCII conversion. It asks for a preview PNG
 * and shows exactly the bytes the encoder will produce, which is the only way
 * a preview of an ASCII wallpaper is worth looking at.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { extname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { createReadStream } from "node:fs";

import { discoverFonts } from "./fonts.ts";
import { diagnoseRamp } from "./layout.ts";
import { RAMPS, resolveRamp } from "./ramp.ts";
import { probe, type Probe } from "./extract.ts";
import { DEFAULT_SETTINGS, buildLayout, renderStill, renderVideo, type Settings } from "./engine.ts";
import type { Format } from "./encode.ts";
import type { ColorMode } from "./render.ts";

const PORT = Number(process.env.PORT ?? 7777);
const HOST = process.env.HOST ?? "127.0.0.1";

const dirs = { uploads: "", outputs: "" };

type Source = { id: string; path: string; name: string; info: Probe };
const sources = new Map<string, Source>();

type Job = {
  id: string;
  status: "running" | "done" | "error";
  stage: string;
  done: number;
  total: number;
  at: number;
  error?: string;
  file?: string;
  name?: string;
};
const jobs = new Map<string, Job>();

/**
 * The scratch directory lives on tmpfs here, so holding every wallpaper of a
 * long session in RAM is not acceptable. Keep the current source plus the
 * previous one (an in-flight preview must not 404), and the eight newest
 * renders.
 */
let previousSourceId: string | null = null;

async function pruneSources(currentId: string) {
  const keep = new Set([currentId, previousSourceId].filter(Boolean) as string[]);
  for (const [id, source] of sources) {
    if (keep.has(id)) continue;
    sources.delete(id);
    await rm(source.path, { force: true });
  }
}

async function pruneOutputs() {
  const done = [...jobs.values()].filter((job) => job.status === "done" && job.file).sort((a, b) => b.at - a.at);
  for (const job of done.slice(8)) {
    if (job.file) await rm(job.file, { force: true });
    job.file = undefined;
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readSettings(url: URL): Settings {
  const q = url.searchParams;
  const n = (key: string, fallback: number) => {
    const raw = q.get(key);
    if (raw === null || raw === "") return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
  };
  const s = (key: string, fallback: string) => {
    const raw = q.get(key);
    return raw === null || raw === "" ? fallback : raw;
  };

  const rampName = s("rampName", "");
  const rampChars = s("ramp", "");

  return {
    ...DEFAULT_SETTINGS,
    cols: Math.max(4, Math.round(n("cols", DEFAULT_SETTINGS.cols))),
    width: n("width", DEFAULT_SETTINGS.width as number),
    height: q.get("height") ? Math.round(n("height", 0)) : undefined,
    fps: q.get("fps") ? n("fps", 0) : undefined,
    fit: s("fit", DEFAULT_SETTINGS.fit) as Settings["fit"],
    lineHeight: n("lineHeight", DEFAULT_SETTINGS.lineHeight),
    font: s("font", ""),
    ramp: rampChars || (rampName ? RAMPS[rampName] ?? "" : ""),
    threshold: n("threshold", DEFAULT_SETTINGS.threshold),
    gamma: n("gamma", DEFAULT_SETTINGS.gamma),
    invert: q.get("invert") === "1" || q.get("invert") === "true",
    colorMode: s("color", DEFAULT_SETTINGS.colorMode) as ColorMode,
    fg: s("fg", DEFAULT_SETTINGS.fg),
    bg: s("bg", DEFAULT_SETTINGS.bg),
    tint: n("tint", DEFAULT_SETTINGS.tint),
    compensate: q.get("compensate") === "1" || q.get("compensate") === "true",
    overlayDim: n("overlayDim", DEFAULT_SETTINGS.overlayDim),
    overlayBoost: n("overlayBoost", DEFAULT_SETTINGS.overlayBoost),
    paper: s("paper", DEFAULT_SETTINGS.paper),
    crf: n("crf", DEFAULT_SETTINGS.crf),
  };
}

function needSource(id: string | null): Source {
  const source = id ? sources.get(id) : undefined;
  if (!source) throw Object.assign(new Error("Unknown source id. Upload a file first."), { status: 404 });
  return source;
}

async function handleUpload(req: IncomingMessage, res: ServerResponse) {
  const rawName = String(req.headers["x-filename"] ?? "upload.mp4");
  const name = rawName.replace(/[^\w.\- ]+/g, "_").slice(-120) || "upload.mp4";
  const ext = extname(name).toLowerCase() || ".mp4";
  const id = randomUUID();
  const path = join(dirs.uploads, `${id}${ext}`);

  await pipeline(req, createWriteStream(path));

  try {
    const info = await probe(path);
    sources.set(id, { id, path, name, info });
    await pruneSources(id);
    previousSourceId = id;
    json(res, 200, { id, name, ...info });
  } catch (error) {
    await rm(path, { force: true });
    throw error;
  }
}

async function handlePreview(url: URL, res: ServerResponse) {
  const source = needSource(url.searchParams.get("id"));
  const settings = readSettings(url);
  const raw = Number(url.searchParams.get("t") ?? 0) || 0;
  const time = Math.min(Math.max(0, raw), Math.max(0, source.info.duration - 0.05));

  const png = await renderStill(source.path, settings, time);
  res.writeHead(200, {
    "content-type": "image/png",
    "cache-control": "no-store",
    "content-length": png.length,
  });
  res.end(png);
}

function handleRender(url: URL, res: ServerResponse) {
  const source = needSource(url.searchParams.get("id"));
  if (source.info.still) {
    json(res, 400, { error: "That source is a single image. Use export png instead." });
    return;
  }
  const settings = readSettings(url);
  const rawFormat = (url.searchParams.get("format") ?? "mp4").toLowerCase();
  const format: Format = rawFormat === "webm" || rawFormat === "gif" ? rawFormat : "mp4";
  const gifWidth = Number(url.searchParams.get("gifWidth") ?? 800) || 800;

  const id = randomUUID();
  const stem = source.name.replace(/\.[^.]+$/, "").replace(/[^\w-]+/g, "-").slice(0, 60) || "ascii";
  const file = join(dirs.outputs, `${stem}-${id.slice(0, 8)}.${format}`);

  const job: Job = { id, status: "running", stage: "queued", done: 0, total: 0, at: Date.now(), file, name: `${stem}.${format}` };
  jobs.set(id, job);

  renderVideo({
    input: source.path,
    output: file,
    settings,
    format,
    gifWidth,
    onProgress: (done, total, stage) => {
      job.done = done;
      job.total = total;
      job.stage = stage;
    },
  })
    .then((result) => {
      job.status = "done";
      job.stage = "done";
      job.done = result.frames;
      job.total = result.frames;
      void pruneOutputs();
    })
    .catch(async (error) => {
      job.status = "error";
      job.error = error instanceof Error ? error.message : String(error);
      await rm(file, { force: true });
    });

  json(res, 202, { jobId: id });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const html = await readFile(join(import.meta.dirname, "ui.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/fonts") {
      const fonts = discoverFonts().map((f) => ({ family: f.family, path: f.path, advanceRatio: f.advanceRatio }));
      json(res, 200, { fonts, ramps: RAMPS, defaults: DEFAULT_SETTINGS });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/coverage") {
      const source = needSource(url.searchParams.get("id"));
      const settings = readSettings(url);
      const { font } = buildLayout(settings, source.info.width, source.info.height);
      const diagnosis = diagnoseRamp(font.family, resolveRamp(settings.ramp, settings.invert));
      json(res, 200, { font: font.family, ...diagnosis });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/upload") {
      await handleUpload(req, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/preview") {
      await handlePreview(url, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/render") {
      handleRender(url, res);
      return;
    }

    const jobMatch = url.pathname.match(/^\/api\/job\/([\w-]+)$/);
    if (req.method === "GET" && jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) {
        json(res, 404, { error: "Unknown job." });
        return;
      }
      json(res, 200, { status: job.status, stage: job.stage, done: job.done, total: job.total, error: job.error, name: job.name });
      return;
    }

    const downloadMatch = url.pathname.match(/^\/api\/job\/([\w-]+)\/download$/);
    if (req.method === "GET" && downloadMatch) {
      const job = jobs.get(downloadMatch[1]);
      if (!job || job.status !== "done" || !job.file || !existsSync(job.file)) {
        json(res, 404, { error: "File not ready." });
        return;
      }
      const type = job.file.endsWith(".gif") ? "image/gif" : job.file.endsWith(".webm") ? "video/webm" : "video/mp4";
      const { statSync } = await import("node:fs");
      res.writeHead(200, {
        "content-type": type,
        "content-disposition": `attachment; filename="${job.name}"`,
        "content-length": statSync(job.file).size,
      });
      createReadStream(job.file).pipe(res);
      return;
    }

    json(res, 404, { error: "Not found." });
  } catch (error) {
    const status = (error as { status?: number }).status ?? 500;
    if (!res.headersSent) {
      json(res, status, { error: error instanceof Error ? error.message : String(error) });
    } else {
      res.end();
    }
  }
});

async function main() {
  const root = await mkdtemp(join(tmpdir(), "ascii-wall-"));
  dirs.uploads = join(root, "in");
  dirs.outputs = join(root, "out");
  mkdirSync(dirs.uploads, { recursive: true });
  mkdirSync(dirs.outputs, { recursive: true });

  // drop scratch left behind by earlier runs, so tmpfs does not grow forever
  const { readdirSync } = await import("node:fs");
  for (const entry of readdirSync(tmpdir())) {
    if (entry === root.split("/").pop()) continue;
    if (!/^ascii-wall-[A-Za-z0-9]{6}$/.test(entry)) continue;
    await rm(join(tmpdir(), entry), { recursive: true, force: true });
  }

  const shutdown = async () => {
    await rm(root, { recursive: true, force: true });
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  server.listen(PORT, HOST, () => {
    console.log(`ascii-wall  →  http://${HOST}:${PORT}`);
    console.log(`scratch     →  ${root}`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
