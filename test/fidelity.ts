/**
 * Objective fidelity check: how close is the render to the video?
 *
 * The eye integrates a cell down to one pixel, so the honest metric is the
 * per-cell mean. This renders a frame with and without the match-video
 * background and reports the average per-channel error against the source,
 * which is what "se ve borroso" or "se ve apagado" actually means numerically.
 */

import { createCanvas, loadImage } from "@napi-rs/canvas";
import { DEFAULT_SETTINGS, renderStill } from "../src/engine.ts";
import { extractFrameRGBA, gridAverage } from "../src/extract.ts";

const file = process.argv[2];
if (!file) {
  console.error("usage: node test/fidelity.ts <video>");
  process.exit(1);
}

const time = 8;
const cols = 300;
const settings = { ...DEFAULT_SETTINGS, cols, width: 1920, height: 1080, height: 1080 };

async function cellMeans(png: Buffer, width: number, height: number) {
  const image = await loadImage(png);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data;
  return data;
}

// source reference, sampled at the same grid the renderer uses
const layout = (await import("../src/engine.ts")).buildLayout(settings, 3840, 2160).layout;
const refPicture = await extractFrameRGBA(file, {
  cols: layout.cols,
  rows: layout.rows,
  fit: settings.fit,
  time,
  picture: { width: 1920, height: 1080 },
});
const reference = gridAverage(refPicture, 1920, 1080, layout.cols, layout.rows);

function meanOf(buf: Uint8Array | Uint8ClampedArray) {
  let r = 0;
  let g = 0;
  let b = 0;
  const n = buf.length / 4;
  for (let i = 0; i < buf.length; i += 4) {
    r += buf[i];
    g += buf[i + 1];
    b += buf[i + 2];
  }
  return [r / n, g / n, b / n];
}

const refMean = meanOf(reference);

for (const [label, dim] of [
  ["ink only", 0],
  ["match video (default)", DEFAULT_SETTINGS.overlayDim],
] as const) {
  const png = await renderStill(file, { ...settings, overlayDim: dim }, time);
  const pixels = await cellMeans(png, layout.cols, layout.rows);
  const mean = meanOf(pixels);
  const error = Math.sqrt(
    ((mean[0] - refMean[0]) ** 2 + (mean[1] - refMean[1]) ** 2 + (mean[2] - refMean[2]) ** 2) / 3,
  );
  console.log(
    `${label}  source ${refMean.map((v) => v.toFixed(0)).join(",")}  render ${mean.map((v) => v.toFixed(0)).join(",")}  mean error ${error.toFixed(1)}/255`,
  );
}

console.log(`\nsource mean: ${refMean.map((v) => v.toFixed(0)).join(",")}`);
