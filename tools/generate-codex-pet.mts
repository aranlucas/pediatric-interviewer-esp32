#!/usr/bin/env node
// Convert Angry Cat's standard Codex animations into ESP32 C++ assets.
//
/* oxlint-disable typescript/no-non-null-assertion, eslint/no-await-in-loop, unicorn/no-array-for-each, unicorn/no-array-sort, anti-slop/require-readable-spacing, oxforge/no-inline-types -- indexed pixel math and sequential image work */
// Usage: node tools/generate-codex-pet.mts --atlas <spritesheet.webp> --output-dir <dir>
//          [--preview-dir <dir>] [--width 144] [--height 156] [--card-rgb 43,54,94]

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import sharp, { type OverlayOptions } from "sharp";

const CELL_WIDTH = 192;
const CELL_HEIGHT = 208;
const ATLAS_COLUMNS = 8;
const ATLAS_ROWS = 11;
const TRANSPARENT_INDEX = 0;
const PALETTE_COLORS = 255;

type Rgb = readonly [number, number, number];

interface Animation {
  readonly cppName: string;
  readonly label: string;
  readonly row: number;
  readonly frameCount: number;
  readonly durationsMs: readonly number[];
  readonly loops: boolean;
}

interface RgbaFrame {
  readonly width: number;
  readonly height: number;
  /** Straight (non-premultiplied) RGBA, 4 bytes per pixel. */
  readonly data: Uint8Array;
}

const ANIMATIONS: readonly Animation[] = [
  {
    cppName: "Idle",
    label: "idle",
    row: 0,
    frameCount: 7,
    durationsMs: [280, 110, 110, 140, 140, 320, 500],
    loops: true,
  },
  {
    cppName: "Waving",
    label: "waving",
    row: 3,
    frameCount: 4,
    durationsMs: [140, 140, 140, 280],
    loops: false,
  },
  {
    cppName: "Jumping",
    label: "jumping",
    row: 4,
    frameCount: 5,
    durationsMs: [140, 140, 140, 140, 280],
    loops: false,
  },
  {
    cppName: "Failed",
    label: "failed",
    row: 5,
    frameCount: 8,
    durationsMs: [140, 140, 140, 140, 140, 140, 140, 240],
    loops: false,
  },
  {
    cppName: "Waiting",
    label: "waiting",
    row: 6,
    frameCount: 6,
    durationsMs: [150, 150, 150, 150, 150, 260],
    loops: false,
  },
  {
    cppName: "Thinking",
    label: "thinking",
    row: 7,
    frameCount: 6,
    durationsMs: [120, 120, 120, 120, 120, 220],
    loops: true,
  },
  {
    cppName: "Review",
    label: "review",
    row: 8,
    frameCount: 6,
    durationsMs: [150, 150, 150, 150, 150, 280],
    loops: false,
  },
];

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

export function rgb565(red: number, green: number, blue: number): number {
  return ((red & 0xf8) << 8) | ((green & 0xfc) << 3) | (blue >> 3);
}

export function expandRgb565(color: number): Rgb {
  const red = (color >> 11) & 0x1f;
  const green = (color >> 5) & 0x3f;
  const blue = color & 0x1f;

  return [(red << 3) | (red >> 2), (green << 2) | (green >> 4), (blue << 3) | (blue >> 2)];
}

export function formatValues(
  values: readonly number[],
  formatter: (value: number) => string,
  perLine: number,
): string {
  const lines: string[] = [];

  for (let offset = 0; offset < values.length; offset += perLine) {
    lines.push(
      `  ${values
        .slice(offset, offset + perLine)
        .map(formatter)
        .join(", ")}`,
    );
  }

  return lines.join(",\n");
}

interface Box {
  /** Indices into the pixel color list. */
  readonly members: number[];
}

/**
 * Median-cut quantizer over opaque RGB pixels. Returns the palette and one
 * palette index per input pixel.
 */
export interface Quantized {
  palette: Rgb[];
  indices: Uint8Array;
}

export interface Extent {
  channel: number;
  range: number;
}

export interface Composited {
  rgb: Uint8Array;
  alpha: Uint8Array;
}

const channelOf = (key: number, c: number): number => (key >> (16 - 8 * c)) & 0xff;

export function medianCut(rgb: Uint8Array, colors: number): Quantized {
  const pixelCount = rgb.length / 3;
  // Count unique colors so boxes work on a histogram, not on every pixel.
  const counts = new Map<number, number>();

  for (let i = 0; i < pixelCount; i++) {
    const key = (rgb[i * 3] << 16) | (rgb[i * 3 + 1] << 8) | rgb[i * 3 + 2];
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const uniqueKeys = [...counts.keys()];

  const extent = (box: Box): Extent => {
    let best = { channel: 0, range: -1 };

    for (let c = 0; c < 3; c++) {
      let min = 255;
      let max = 0;

      for (const m of box.members) {
        const v = channelOf(uniqueKeys[m], c);

        if (v < min) {
          min = v;
        }
        if (v > max) {
          max = v;
        }
      }

      if (max - min > best.range) {
        best = { channel: c, range: max - min };
      }
    }

    return best;
  };

  const boxes: Box[] = [{ members: uniqueKeys.map((_, i) => i) }];

  while (boxes.length < colors) {
    // Split the box covering the most pixels that can still be split.
    let target = -1;
    let targetWeight = -1;

    for (let b = 0; b < boxes.length; b++) {
      const box = boxes[b];

      if (box.members.length < 2) {
        continue;
      }
      const weight = box.members.reduce((sum, m) => sum + counts.get(uniqueKeys[m])!, 0);

      if (weight > targetWeight) {
        target = b;
        targetWeight = weight;
      }
    }

    if (target < 0) {
      break;
    }
    const box = boxes[target];
    const axis = extent(box).channel;

    const sorted = [...box.members].sort(
      (a, b) => channelOf(uniqueKeys[a], axis) - channelOf(uniqueKeys[b], axis),
    );

    // Split at the weighted median so both halves cover similar pixel counts.
    let seen = 0;
    let cut = 1;

    for (let i = 0; i < sorted.length - 1; i++) {
      seen += counts.get(uniqueKeys[sorted[i]])!;
      cut = i + 1;

      if (seen * 2 >= targetWeight) {
        break;
      }
    }

    boxes.splice(target, 1, { members: sorted.slice(0, cut) }, { members: sorted.slice(cut) });
  }

  const palette: Rgb[] = [];
  const keyToIndex = new Map<number, number>();
  boxes.forEach((box, paletteIndex) => {
    let weight = 0;
    const sum = [0, 0, 0];

    for (const m of box.members) {
      const key = uniqueKeys[m];
      const n = counts.get(key)!;
      weight += n;

      for (let c = 0; c < 3; c++) {
        sum[c] += channelOf(key, c) * n;
      }
      keyToIndex.set(key, paletteIndex);
    }

    palette.push([
      Math.round(sum[0] / weight),
      Math.round(sum[1] / weight),
      Math.round(sum[2] / weight),
    ]);
  });

  const indices = new Uint8Array(pixelCount);

  for (let i = 0; i < pixelCount; i++) {
    const key = (rgb[i * 3] << 16) | (rgb[i * 3 + 1] << 8) | rgb[i * 3 + 2];
    indices[i] = keyToIndex.get(key)!;
  }

  return { palette, indices };
}

async function extractFrames(atlasPath: string): Promise<Map<Animation, RgbaFrame[]>> {
  const atlas = sharp(atlasPath).ensureAlpha();
  const { width, height } = await atlas.metadata();
  const expectedWidth = CELL_WIDTH * ATLAS_COLUMNS;
  const expectedHeight = CELL_HEIGHT * ATLAS_ROWS;

  if (width !== expectedWidth || height !== expectedHeight) {
    fail(
      `expected a Codex v2 atlas at (${expectedWidth}, ${expectedHeight}), got (${width}, ${height})`,
    );
  }

  const { data } = await atlas.raw().toBuffer({ resolveWithObject: true });
  const extracted = new Map<Animation, RgbaFrame[]>();

  for (const animation of ANIMATIONS) {
    const frames: RgbaFrame[] = [];

    for (let column = 0; column < animation.frameCount; column++) {
      const frame = new Uint8Array(CELL_WIDTH * CELL_HEIGHT * 4);
      let opaque = false;

      for (let y = 0; y < CELL_HEIGHT; y++) {
        const start = ((animation.row * CELL_HEIGHT + y) * expectedWidth + column * CELL_WIDTH) * 4;
        const row = data.subarray(start, start + CELL_WIDTH * 4);
        frame.set(row, y * CELL_WIDTH * 4);

        for (let x = 3; x < row.length && !opaque; x += 4) {
          opaque = row[x] !== 0;
        }
      }

      if (!opaque) {
        fail(`${animation.label} frame ${column} is unexpectedly empty`);
      }
      frames.push({ width: CELL_WIDTH, height: CELL_HEIGHT, data: frame });
    }

    extracted.set(animation, frames);
  }

  return extracted;
}

/** Lanczos resize of a straight-alpha frame; sharp premultiplies internally. */
async function resizeFrame(frame: RgbaFrame, width: number, height: number): Promise<RgbaFrame> {
  const { data } = await sharp(frame.data, {
    raw: { width: frame.width, height: frame.height, channels: 4 },
  })
    .resize(width, height, { fit: "fill", kernel: "lanczos3" })
    .raw()
    .toBuffer({ resolveWithObject: true });

  return { width, height, data: new Uint8Array(data) };
}

/** Alpha-composite over a solid background; returns packed RGB and the alpha plane. */
function compositeOver(frame: RgbaFrame, background: Rgb): Composited {
  const pixels = frame.width * frame.height;
  const rgb = new Uint8Array(pixels * 3);
  const alpha = new Uint8Array(pixels);

  for (let i = 0; i < pixels; i++) {
    const a = frame.data[i * 4 + 3];
    alpha[i] = a;

    for (let c = 0; c < 3; c++) {
      rgb[i * 3 + c] = Math.round((frame.data[i * 4 + c] * a + background[c] * (255 - a)) / 255);
    }
  }

  return { rgb, alpha };
}

async function writePreviews(
  previewDir: string,
  previews: Map<Animation, RgbaFrame[]>,
  background: Rgb,
): Promise<void> {
  mkdirSync(previewDir, { recursive: true });
  const first = previews.get(ANIMATIONS[0])![0];
  const { width, height } = first;
  const rowHeight = height + 24;
  const columns = Math.max(...[...previews.values()].map((frames) => frames.length));
  const overlays: OverlayOptions[] = [];

  let y = 0;

  for (const animation of ANIMATIONS) {
    const frames = previews.get(animation)!;
    const strip = Buffer.concat(frames.map((f) => f.data));
    await sharp(strip, {
      raw: { width, height: height * frames.length, channels: 4, pageHeight: height },
    })
      .gif({ delay: [...animation.durationsMs], loop: 0 })
      .toFile(join(previewDir, `${animation.label}.gif`));

    const label = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="24"><text x="4" y="16" font-size="12" fill="white">${animation.label}</text></svg>`,
    );

    overlays.push({ input: label, left: 0, top: y });

    for (const [index, frame] of frames.entries()) {
      overlays.push({
        input: Buffer.from(frame.data),
        raw: { width, height, channels: 4 },
        left: index * width,
        top: y + 24,
      });
    }

    y += rowHeight;
  }

  await sharp({
    create: {
      width: width * columns,
      height: rowHeight * ANIMATIONS.length,
      channels: 3,
      background: { r: background[0], g: background[1], b: background[2] },
    },
  })
    .composite(overlays)
    .png()
    .toFile(join(previewDir, "contact-sheet.png"));
}

function parseCardRgb(text: string): Rgb {
  const parts = text.split(",").map((part) => Number.parseInt(part, 10));

  if (parts.length !== 3 || parts.some((part) => Number.isNaN(part) || part < 0 || part > 255)) {
    fail("--card-rgb must contain three values from 0 to 255");
  }

  // SAFETY: the length check above guarantees exactly three entries.
  const [red, green, blue] = parts as [number, number, number];

  return expandRgb565(rgb565(red, green, blue));
}

function headerText(width: number, height: number, frameCount: number): string {
  const animationNames = ANIMATIONS.map((animation) => `  ${animation.cppName}`).join(",\n");

  return `#pragma once

#include <Arduino.h>

enum class AngryCatAnimation : uint8_t {
${animationNames},
  Count,
};

struct AngryCatAnimationClip {
  uint8_t firstFrame;
  uint8_t frameCount;
  bool loops;
};

constexpr uint16_t kAngryCatFrameWidth = ${width};
constexpr uint16_t kAngryCatFrameHeight = ${height};
constexpr uint8_t kAngryCatFrameCount = ${frameCount};
constexpr uint8_t kAngryCatAnimationCount =
    static_cast<uint8_t>(AngryCatAnimation::Count);
constexpr uint32_t kAngryCatFramePixelCount =
    static_cast<uint32_t>(kAngryCatFrameWidth) * kAngryCatFrameHeight;
constexpr uint8_t kAngryCatTransparentIndex = 0;

extern const AngryCatAnimationClip
    kAngryCatAnimationClips[kAngryCatAnimationCount];
extern const uint16_t kAngryCatFrameDurationsMs[kAngryCatFrameCount];
extern const uint16_t kAngryCatPalette[256];
extern const uint8_t
    kAngryCatFrames[kAngryCatFrameCount][kAngryCatFramePixelCount];
`;
}

function sourceText(palette: readonly number[], frames: readonly (readonly number[])[]): string {
  const clips: string[] = [];
  const durations: number[] = [];
  let firstFrame = 0;

  for (const animation of ANIMATIONS) {
    clips.push(`  {${firstFrame}, ${animation.frameCount}, ${animation.loops ? "true" : "false"}}`);
    durations.push(...animation.durationsMs);
    firstFrame += animation.frameCount;
  }

  const frameBlocks = frames.map((frame) => `{\n${formatValues(frame, String, 24)}\n}`);

  return (
    '#include "angry_cat_frames.h"\n\n' +
    "// Generated from approved standard rows in the installed Codex Angry Cat atlas.\n" +
    "const AngryCatAnimationClip kAngryCatAnimationClips[kAngryCatAnimationCount] PROGMEM = {\n" +
    clips.join(",\n") +
    "\n};\n\n" +
    "const uint16_t kAngryCatFrameDurationsMs[kAngryCatFrameCount] PROGMEM = {\n" +
    formatValues(durations, String, 16) +
    "\n};\n\n" +
    "const uint16_t kAngryCatPalette[256] PROGMEM = {\n" +
    formatValues(palette, (value) => `0x${value.toString(16).toUpperCase().padStart(4, "0")}`, 12) +
    "\n};\n\n" +
    "const uint8_t kAngryCatFrames[kAngryCatFrameCount][kAngryCatFramePixelCount] PROGMEM = {\n" +
    frameBlocks.join(",\n") +
    "\n};\n"
  );
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      atlas: { type: "string" },
      "output-dir": { type: "string" },
      "preview-dir": { type: "string" },
      width: { type: "string", default: "144" },
      height: { type: "string", default: "156" },
      "card-rgb": { type: "string", default: "43,54,94" },
    },
  });

  if (!values.atlas || !values["output-dir"]) {
    fail(
      "usage: generate-codex-pet.mts --atlas <file> --output-dir <dir> [--preview-dir <dir>] [--width N] [--height N] [--card-rgb R,G,B]",
    );
  }

  const width = Number.parseInt(values.width, 10);
  const height = Number.parseInt(values.height, 10);
  const cardRgb = parseCardRgb(values["card-rgb"]);

  const extracted = await extractFrames(values.atlas);

  const compositedFrames: Uint8Array[] = [];
  const alphaFrames: Uint8Array[] = [];
  const previews = new Map<Animation, RgbaFrame[]>();

  for (const [animation, sourceFrames] of extracted) {
    const rgbaPreviews: RgbaFrame[] = [];

    for (const source of sourceFrames) {
      const resized = await resizeFrame(source, width, height);
      const { rgb, alpha } = compositeOver(resized, cardRgb);
      compositedFrames.push(rgb);
      alphaFrames.push(alpha);
      const preview = new Uint8Array(width * height * 4);

      for (let i = 0; i < width * height; i++) {
        preview.set(rgb.subarray(i * 3, i * 3 + 3), i * 4);
        preview[i * 4 + 3] = alpha[i]!;
      }

      rgbaPreviews.push({ width, height, data: preview });
    }

    previews.set(animation, rgbaPreviews);
  }

  const combined = new Uint8Array(width * height * 3 * compositedFrames.length);
  compositedFrames.forEach((frame, index) => combined.set(frame, index * width * height * 3));
  const quantized = medianCut(combined, PALETTE_COLORS);

  const palette = [rgb565(...cardRgb), ...quantized.palette.map(([r, g, b]) => rgb565(r, g, b))];

  while (palette.length < 256) {
    palette.push(palette[0]);
  }

  const framePixels = width * height;

  const frames = alphaFrames.map((alpha, index) => {
    const out: number[] = Array.from<number>({ length: framePixels });

    for (let i = 0; i < framePixels; i++) {
      out[i] = alpha[i] > 0 ? quantized.indices[index * framePixels + i] + 1 : TRANSPARENT_INDEX;
    }

    return out;
  });

  const outputDir = values["output-dir"];
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, "angry_cat_frames.h"), headerText(width, height, frames.length));
  writeFileSync(join(outputDir, "angry_cat_frames.cpp"), sourceText(palette, frames));

  if (values["preview-dir"]) {
    await writePreviews(values["preview-dir"], previews, cardRgb);
  }

  console.log(
    `generated ${ANIMATIONS.length} animations / ${frames.length} frames at ${width}x${height}; indexed payload=${frames.length * framePixels} bytes`,
  );
}

if (import.meta.main) {
  await main();
}
