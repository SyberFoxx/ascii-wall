/**
 * Font registration and metric measurement.
 *
 * The whole layout depends on one number: the horizontal advance of a glyph
 * divided by the font size. For a monospace face that is a constant (0.6 for
 * JetBrains Mono, DejaVu Sans Mono, most coding fonts). Knowing it lets us
 * solve the font size backwards from a pixel-exact target width.
 */

import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import { existsSync } from "node:fs";

export type FontInfo = {
  family: string;
  path: string;
  /** advance / fontSize, measured at 100px and assumed linear (scalable outline font) */
  advanceRatio: number;
};

const CANDIDATES: Array<{ family: string; paths: string[] }> = [
  {
    family: "JetBrains Mono",
    paths: [
      "/usr/share/fonts/TTF/JetBrainsMonoNLNerdFontMono-Regular.ttf",
      "/usr/share/fonts/TTF/JetBrainsMonoNerdFontMono-Regular.ttf",
      "/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Regular.ttf",
    ],
  },
  {
    family: "DejaVu Sans Mono",
    paths: ["/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"],
  },
  {
    family: "Liberation Mono",
    paths: ["/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf"],
  },
  {
    family: "Noto Sans Mono",
    paths: ["/usr/share/fonts/noto/NotoSansMono-Regular.ttf"],
  },
  {
    family: "Ubuntu Mono",
    paths: ["/usr/share/fonts/truetype/ubuntu/UbuntuMono-R.ttf"],
  },
  {
    family: "Fira Code",
    paths: ["/usr/share/fonts/truetype/firacode/FiraCode-Regular.ttf"],
  },
  {
    family: "Hack",
    paths: ["/usr/share/fonts/TTF/HackNerdFontMono-Regular.ttf"],
  },
  {
    family: "Maple Mono",
    paths: ["/usr/share/fonts/maple-mono-nf/MapleMono-NF-Regular.ttf"],
  },
  {
    family: "Cascadia Mono",
    paths: ["/usr/share/fonts/truetype/cascadia/CascadiaMono.ttf"],
  },
  {
    family: "Roboto Mono",
    paths: ["/usr/share/fonts/truetype/roboto-mono/RobotoMono-Regular.ttf"],
  },
];

const measuring = createCanvas(10, 10);

/** Advance width of one glyph at `px`, as a fraction of `px`. */
export function advanceRatioOf(family: string, px = 100): number {
  const ctx = measuring.getContext("2d");
  ctx.font = `${px}px "${family}"`;
  return ctx.measureText("M").width / px;
}

let cache: FontInfo[] | null = null;

/** Registers every monospace face we can find on this machine, once per process. */
export function discoverFonts(extraPaths: string[] = []): FontInfo[] {
  if (cache && extraPaths.length === 0) return cache;

  const found: FontInfo[] = [];
  const seen = new Set<string>();
  const seenFamily = new Set<string>();

  const tryRegister = (family: string, path: string) => {
    if (seen.has(path) || seenFamily.has(family) || !existsSync(path)) return;
    seen.add(path);
    const ok = GlobalFonts.registerFromPath(path, family);
    if (!ok) return;
    const ratio = advanceRatioOf(family);
    if (!Number.isFinite(ratio) || ratio <= 0.2 || ratio >= 1) return;
    seenFamily.add(family);
    found.push({ family, path, advanceRatio: ratio });
  };

  for (const candidate of CANDIDATES) {
    for (const path of candidate.paths) {
      tryRegister(candidate.family, path);
    }
  }

  for (const path of extraPaths) {
    const family = path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "Custom";
    tryRegister(family, path);
  }

  if (found.length === 0) {
    throw new Error(
      "No usable monospace font found. Pass --font /path/to/font.ttf",
    );
  }

  cache = found;
  return found;
}

export function pickFont(familyOrPath?: string): FontInfo {
  const fonts = discoverFonts();
  if (!familyOrPath) return fonts[0];

  const byPath = fonts.find((f) => f.path === familyOrPath);
  if (byPath) return byPath;

  const needle = familyOrPath.toLowerCase();
  const byFamily =
    fonts.find((f) => f.family.toLowerCase() === needle) ??
    fonts.find((f) => f.family.toLowerCase().includes(needle));
  if (byFamily) return byFamily;

  if (existsSync(familyOrPath)) {
    const extra = discoverFonts([familyOrPath]);
    const match = extra.find((f) => f.path === familyOrPath);
    if (match) return match;
  }

  throw new Error(
    `Font not found: ${familyOrPath}. Available: ${fonts.map((f) => f.family).join(", ")}`,
  );
}
