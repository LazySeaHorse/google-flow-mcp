import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { GFlowError } from "../errors.js";

const execFileAsync = promisify(execFile);

/**
 * Image helpers for the opt-in visual tools. Everything here is deliberately lazy:
 * `sharp` is an optional dependency and `ffmpeg` an optional system binary, and the server must run
 * (text tools only) without either of them.
 *
 * All output is a small JPEG. A 512px JPEG costs a few hundred tokens; a full-size PNG costs thousands.
 */

export class VisualUnavailableError extends GFlowError {
  constructor(message: string) {
    super("VISUAL_UNAVAILABLE", message);
  }
}

export const DEFAULT_MAX_DIM = 512;
export const MAX_ALLOWED_DIM = 1568;
export const MAX_FRAMES = 8;
const SHEET_COLUMNS_MAX = 4;

import type sharpFactory from "sharp";

type Sharp = typeof sharpFactory;

let sharpModule: Sharp | undefined;

async function loadSharp(): Promise<Sharp> {
  if (sharpModule) return sharpModule;
  try {
    const mod = (await import("sharp")) as unknown as { default?: Sharp } & Sharp;
    sharpModule = mod.default ?? mod;
    return sharpModule;
  } catch {
    throw new VisualUnavailableError(
      "Image tools need the optional 'sharp' package. Install it with `npm install sharp`, or read the file path directly."
    );
  }
}

/** "1376x768" for an image file, or undefined when sharp is unavailable or the file cannot be read. */
export async function imageSize(path: string): Promise<string | undefined> {
  try {
    const meta = await (await loadSharp())(path).metadata();
    return meta.width && meta.height ? `${meta.width}x${meta.height}` : undefined;
  } catch {
    return undefined;
  }
}

export function clampDim(maxDim: number | undefined): number {
  const value = Math.round(maxDim ?? DEFAULT_MAX_DIM);
  return Math.min(Math.max(value, 64), MAX_ALLOWED_DIM);
}

/** Downscale (never upscale) any image Buffer to a JPEG fitting inside maxDim x maxDim. */
export async function toSmallJpeg(input: Buffer | string, maxDim?: number): Promise<Buffer> {
  const sharp = await loadSharp();
  const dim = clampDim(maxDim);
  return sharp(input)
    .rotate() // honour EXIF orientation
    .resize({ width: dim, height: dim, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" }) // JPEG has no alpha
    .jpeg({ quality: 80, mozjpeg: true })
    .toBuffer();
}

async function ffmpegAvailable(): Promise<boolean> {
  try {
    await execFileAsync("ffmpeg", ["-version"], { timeout: 10000 });
    return true;
  } catch {
    return false;
  }
}

/** `n` evenly spaced frames from a video as small JPEGs (centres of n equal segments). */
export async function extractFrames(videoPath: string, n: number, maxDim?: number): Promise<Buffer[]> {
  if (!(await ffmpegAvailable())) {
    throw new VisualUnavailableError(
      "Video frames need ffmpeg on PATH (e.g. `brew install ffmpeg`). Image results work without it."
    );
  }
  const count = Math.min(Math.max(Math.round(n), 1), MAX_FRAMES);
  const duration = await probeDuration(videoPath);
  const dim = clampDim(maxDim);
  const frames: Buffer[] = [];

  for (let i = 0; i < count; i++) {
    const t = duration > 0 ? (duration * (i + 0.5)) / count : 0;
    const { stdout } = await execFileAsync(
      "ffmpeg",
      [
        "-v", "error",
        "-ss", t.toFixed(3),
        "-i", videoPath,
        "-frames:v", "1",
        "-vf", `scale='min(${dim},iw)':'min(${dim},ih)':force_original_aspect_ratio=decrease`,
        "-f", "image2pipe",
        "-c:v", "mjpeg",
        "-q:v", "5",
        "pipe:1"
      ],
      { encoding: "buffer", maxBuffer: 32 * 1024 * 1024, timeout: 60000 }
    );
    if (stdout.length === 0) throw new VisualUnavailableError(`ffmpeg could not read a frame from ${videoPath}.`);
    frames.push(stdout);
  }
  return frames;
}

export async function probeDuration(videoPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", videoPath],
      { timeout: 20000 }
    );
    const seconds = Number.parseFloat(stdout.trim());
    return Number.isFinite(seconds) ? seconds : 0;
  } catch {
    return 0;
  }
}

/**
 * Compose several images into one grid JPEG. One composite costs about the same as a single image,
 * which is the whole point: look at six results for the price of one.
 */
export async function contactSheet(images: Buffer[], maxDim?: number): Promise<Buffer> {
  if (images.length === 0) throw new VisualUnavailableError("Nothing to show.");
  if (images.length === 1) return toSmallJpeg(images[0], maxDim);

  const sharp = await loadSharp();
  const total = clampDim(maxDim);
  const columns = Math.min(images.length, images.length <= 4 ? 2 : SHEET_COLUMNS_MAX);
  const rows = Math.ceil(images.length / columns);
  const gap = 4;
  const cell = Math.max(Math.floor((total - gap * (columns - 1)) / columns), 32);

  const tiles = await Promise.all(
    images.map((img) =>
      sharp(img)
        .rotate()
        .resize({ width: cell, height: cell, fit: "contain", background: "#222222" })
        .flatten({ background: "#222222" })
        .jpeg({ quality: 80 })
        .toBuffer()
    )
  );

  const width = columns * cell + gap * (columns - 1);
  const height = rows * cell + gap * (rows - 1);
  return sharp({ create: { width, height, channels: 3, background: "#000000" } })
    .composite(tiles.map((input, i) => ({ input, left: (i % columns) * (cell + gap), top: Math.floor(i / columns) * (cell + gap) })))
    .jpeg({ quality: 80, mozjpeg: true })
    .toBuffer();
}
