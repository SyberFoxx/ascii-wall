/**
 * How much of its cell does each glyph actually cover, and can a ramp even
 * represent a bright pixel on a dark background?
 *
 *   average = glyph * coverage + bg * (1 - coverage)
 *
 * With a fixed glyph ceiling of 255 and bg=10, a cell can only reach brightness
 * `L` if coverage >= (L - bg) / (255 - bg). This prints that table per ramp.
 */

import { createCanvas } from "@napi-rs/canvas";
import { pickFont } from "../src/fonts.ts";
import { solveLayout } from "../src/layout.ts";
import { RAMPS } from "../src/ramp.ts";

const font = pickFont();
const layout = solveLayout({
  width: 1920,
  height: 1080,
  cols: 320,
  advanceRatio: font.advanceRatio,
  lineHeight: 1,
  fontFamily: font.family,
});

const reference = 64;
const scale = reference / layout.fontSize;
const cellW = Math.max(2, Math.round(layout.charWidth * scale));
const cellH = Math.max(2, Math.round(layout.lineHeightPx * scale));
const canvas = createCanvas(cellW, cellH);
const ctx = canvas.getContext("2d");
ctx.font = `${reference}px "${font.family}"`;
ctx.textBaseline = "middle";
ctx.textAlign = "left";
ctx.fillStyle = "#fff";

function coverageOf(glyph: string): number {
  if (glyph === " ") return 0;
  ctx.clearRect(0, 0, cellW, cellH);
  ctx.fillText(glyph, 0, cellH / 2);
  const px = ctx.getImageData(0, 0, cellW, cellH).data;
  let ink = 0;
  for (let i = 3; i < px.length; i += 4) ink += px[i];
  return ink / (255 * cellW * cellH);
}

const bg = 10;
const ceiling = (c: number) => Math.round(255 * c + bg * (1 - c));

console.log(`cell ${cellW}x${cellH}px at ${layout.fontSize.toFixed(2)}px font\n`);

for (const name of ["classic", "terminal", "blocks", "matrix", "standard"]) {
  const ramp = [...RAMPS[name]];
  const covs = ramp.map(coverageOf);
  const max = Math.max(...covs);
  const brightest = ceiling(max);
  console.log(
    `${name.padEnd(9)} glyphs ${String(ramp.length).padStart(2)}  max coverage ${(max * 100).toFixed(1).padStart(5)}%  → brightest reachable cell ${String(brightest).padStart(3)}/255`,
  );
  console.log(
    `          ${ramp.map((g, i) => `${g === " " ? "·" : g}=${(covs[i] * 100).toFixed(0)}`).join(" ")}\n`,
  );
}

console.log("brightness a cell can reach, by coverage:");
for (const c of [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.7, 0.9]) {
  console.log(`  coverage ${(c * 100).toFixed(0).padStart(2)}% → ${String(ceiling(c)).padStart(3)}/255`);
}
