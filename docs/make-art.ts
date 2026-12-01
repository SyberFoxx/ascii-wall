/**
 * Draws the demo artwork used by docs/make-demo.sh.
 *
 * It is generated, not photographed, so the repository ships no third party
 * media. The scene is built to exercise what ASCII conversion actually cares
 * about: smooth gradients (sky), hard silhouettes (mountains), a blown
 * highlight (the sun) and fine detail (stars, water lines).
 *
 *   node docs/make-art.ts docs/art.png
 */

import { createCanvas } from "@napi-rs/canvas";
import { writeFileSync } from "node:fs";

const W = 1600;
const H = 900;
const HORIZON = Math.round(H * 0.62);

const canvas = createCanvas(W, H);
const ctx = canvas.getContext("2d");

// deterministic pseudo random so the artwork is reproducible
let seed = 20260301;
const random = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

/* sky */
const sky = ctx.createLinearGradient(0, 0, 0, HORIZON);
sky.addColorStop(0, "#0b1030");
sky.addColorStop(0.42, "#3a1f5c");
sky.addColorStop(0.68, "#a8335c");
sky.addColorStop(0.86, "#e4693c");
sky.addColorStop(1, "#f7a94a");
ctx.fillStyle = sky;
ctx.fillRect(0, 0, W, HORIZON);

/* stars, fading out toward the horizon */
for (let i = 0; i < 420; i++) {
  const x = random() * W;
  const y = random() * HORIZON * 0.62;
  const fade = 1 - y / (HORIZON * 0.62);
  const r = random() < 0.08 ? 1.6 : 1;
  ctx.globalAlpha = 0.15 + fade * 0.75;
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}
ctx.globalAlpha = 1;

/* sun and its halo */
const sunX = W * 0.66;
const sunY = HORIZON - 118;
const halo = ctx.createRadialGradient(sunX, sunY, 10, sunX, sunY, 260);
halo.addColorStop(0, "rgba(255,238,190,0.85)");
halo.addColorStop(0.35, "rgba(255,170,90,0.35)");
halo.addColorStop(1, "rgba(255,120,60,0)");
ctx.fillStyle = halo;
ctx.beginPath();
ctx.arc(sunX, sunY, 260, 0, Math.PI * 2);
ctx.fill();

ctx.fillStyle = "#fff3cf";
ctx.beginPath();
ctx.arc(sunX, sunY, 58, 0, Math.PI * 2);
ctx.fill();

/* thin clouds */
for (let i = 0; i < 7; i++) {
  const y = 120 + random() * 300;
  const w = 200 + random() * 520;
  const x = random() * W;
  ctx.globalAlpha = 0.06 + random() * 0.1;
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.ellipse(x, y, w / 2, 6 + random() * 10, 0, 0, Math.PI * 2);
  ctx.fill();
}
ctx.globalAlpha = 1;

/* three mountain ridges, back to front */
const ridges = [
  { base: HORIZON + 4, height: 210, color: "#5b2a4e", steps: 9, alpha: 0.85 },
  { base: HORIZON + 8, height: 150, color: "#3a1a37", steps: 7, alpha: 0.92 },
  { base: HORIZON + 12, height: 96, color: "#1d0d20", steps: 5, alpha: 1 },
];

for (const ridge of ridges) {
  ctx.globalAlpha = ridge.alpha;
  ctx.fillStyle = ridge.color;
  ctx.beginPath();
  ctx.moveTo(-40, ridge.base);
  const span = (W + 80) / ridge.steps;
  for (let i = 0; i <= ridge.steps; i++) {
    const x = -40 + span * i;
    const peak = ridge.base - ridge.height * (0.45 + random() * 0.55);
    ctx.lineTo(x - span * 0.5, peak);
    ctx.lineTo(x, ridge.base - ridge.height * 0.12 * random());
  }
  ctx.lineTo(W + 40, ridge.base);
  ctx.closePath();
  ctx.fill();
}
ctx.globalAlpha = 1;

/* water */
const water = ctx.createLinearGradient(0, HORIZON, 0, H);
water.addColorStop(0, "#141024");
water.addColorStop(0.35, "#1b1430");
water.addColorStop(1, "#07060f");
ctx.fillStyle = water;
ctx.fillRect(0, HORIZON, W, H - HORIZON);

/* reflected sun on the water */
for (let y = HORIZON; y < H; y += 3) {
  const depth = (y - HORIZON) / (H - HORIZON);
  const spread = 18 + depth * 150;
  const wobble = Math.sin(y * 0.12) * (6 + depth * 26);
  const alpha = (1 - depth) * 0.5;
  ctx.globalAlpha = alpha;
  ctx.fillStyle = "#ffcf8a";
  ctx.fillRect(sunX - spread / 2 + wobble, y, spread, 2);
}
ctx.globalAlpha = 1;

/* water lines: fine detail for the conversion to bite into */
for (let y = HORIZON + 6; y < H; y += 7) {
  const depth = (y - HORIZON) / (H - HORIZON);
  ctx.globalAlpha = 0.05 + depth * 0.18;
  ctx.strokeStyle = "#8ecae6";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x < W; x += 24) {
    ctx.lineTo(x, y + Math.sin(x * 0.02 + y * 0.15) * (1 + depth * 5));
  }
  ctx.stroke();
}
ctx.globalAlpha = 1;

/* a few birds, small and dark, to give the sky something to hold */
ctx.strokeStyle = "#120b1c";
ctx.lineWidth = 3;
for (let i = 0; i < 6; i++) {
  const x = 180 + random() * 900;
  const y = 150 + random() * 220;
  const size = 9 + random() * 8;
  ctx.beginPath();
  ctx.moveTo(x - size, y);
  ctx.quadraticCurveTo(x - size / 2, y - size * 0.65, x, y);
  ctx.quadraticCurveTo(x + size / 2, y - size * 0.65, x + size, y);
  ctx.stroke();
}

const target = process.argv[2] ?? "docs/art.png";
writeFileSync(target, await canvas.encode("png"));
console.log(`→ ${target} ${W}x${H}`);
