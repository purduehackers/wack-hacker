/** @fileoverview Render dithered Commit Overflow avatars and reversible Santa hat adjustments. */

import { Result } from "better-result";
import sharp, { type Sharp } from "sharp";
import { z } from "zod";

import { UpstreamError } from "../../shared/core/errors.ts";

const sticker = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 56 36" width="56" height="36" shape-rendering="crispEdges">
  <defs>
    <pattern id="wool" width="2" height="2" patternUnits="userSpaceOnUse">
      <path fill="#891d36" d="M0 0h2v2H0z"/>
      <path fill="#df2e41" d="M0 0h1v1H0zM1 1h1v1H1z"/>
    </pattern>
    <pattern id="snow" width="2" height="2" patternUnits="userSpaceOnUse">
      <path fill="#a4ffbb" d="M0 0h2v2H0z"/>
      <path fill="#f5fff7" d="M0 0h1v1H0zM1 1h1v1H1z"/>
    </pattern>
  </defs>
  <!-- Folded cap -->
  <path fill="#0d0d0d" d="M3 28v-6h2v-5h2v-4h3v-3h3V7h4V5h4V3h6V1h13v2h4v2h3v3h2v3h2v8h-9v-3h-3v3h2v4h2v6z"/>
  <path fill="#891d36" d="M5 27v-5h2v-5h2v-4h3v-3h3V8h3V6h4V4h6V3h11v2h4v2h3v2h1v3h2v5h-5v-3h-4v-2h-3v7h2v4h2v4z"/>
  <path fill="url(#wool)" d="M13 26l7-9 12-5-2 7 6-4 3 9zM39 6h4v2h2v2h2v4l-5-3-4-1z"/>
  <path fill="#ef3444" d="M5 27v-5h2v-5h2v-4h3v-3h3V8h3V6h4V4h6V3h11v2h4v2h-7v2h-3v3h-2v4h-3v4h-6v2h-6v4z"/>
  <path fill="#ff7464" d="M10 17v-3h2v-3h4V9h4V7h4V5h6v2h-4v2h-4v2h-4v2h-3v2h-2v2zM8 20h2v2H8z"/>
  <path fill="#c41e39" d="M28 23l7-5 2 6zM16 20l8-7-2 5z"/>
  <!-- Snowball -->
  <path fill="#0d0d0d" d="M45 14h7v2h2v2h2v7h-2v2h-2v2h-7v-2h-2v-2h-2v-7h2v-2h2z"/>
  <path fill="#a4ffbb" d="M46 16h5v2h2v1h1v5h-2v2h-2v1h-4v-2h-2v-2h-1v-4h1v-2h2z"/>
  <path fill="#f5fff7" d="M46 16h5v2h2v4h-2v2h-6v-1h-2v-4h1v-2h2z"/>
  <path fill="url(#snow)" d="M47 23h4v-2h2v3h-2v2h-4z"/>
  <!-- Fluffy brim -->
  <path fill="#0d0d0d" d="M0 27h2v-2h4v-2h7v-2h21v1h6v2h4v2h2v8h-2v2h-7v-2h-7v-1H16v1H9v2H2v-2H0z"/>
  <path fill="#a4ffbb" d="M2 28h2v-2h3v-1h7v-2h19v1h6v2h4v2h1v5h-6v-1h-7v-1H15v1H8v2H2z"/>
  <path fill="url(#snow)" d="M3 29h4v-2h7v-1h20v1h5v2h4v3h-6v-2H11v1H7v2H3z"/>
  <path fill="#f5fff7" d="M2 28h2v-2h3v-1h7v-2h19v1h6v2h3v4h-3v-1h-5v-1h-7v1h-4v-1h-9v1H8v2H2z"/>
</svg>
`;

function clamp(value: number, min: number, max: number) {
  return value < min ? min : Math.min(value, max);
}

// Use the brim geometry from commit-overflow-website/src/lib/hat.ts.
// Coordinates are on the 128px dither grid, before Discord's circular crop.
const centered = { x: 68, y: 27, size: 64 };
const side = 64;

function isWideIcon(
  background: (x: number, y: number) => boolean,
  left: number,
  right: number,
  crown: number,
) {
  if (right - left < 28 || crown > 30) return false;
  let straightRows = 0;
  for (let y = crown; y < crown + 10; y++) {
    if (
      !background(left + 1, y) &&
      !background(right - 2, y) &&
      (left < 2 || background(left - 2, y)) &&
      (right >= side - 1 || background(right + 1, y))
    )
      straightRows++;
  }
  return straightRows >= 8;
}

function silhouette(pixels: Buffer) {
  // Estimate each row's background from its edges so a smooth gradient
  // does not look like a head. Transparent avatars use alpha alone.
  const transparent = pixels.readUInt8(3) < 96;
  const background = (x: number, y: number) => {
    const row = y * side * 4;
    const offset = row + x * 4;
    if (transparent) return pixels.readUInt8(offset + 3) < 96;
    if (pixels.readUInt8(offset + 3) < 96) return false;
    return [0, 1, 2].every((channel) => {
      const left = pixels.readUInt8(row + channel);
      const right = pixels.readUInt8(row + (side - 1) * 4 + channel);
      const expected = left + ((right - left) * x) / (side - 1);
      return Math.abs(pixels.readUInt8(offset + channel) - expected) < 32;
    });
  };
  if (!background(side - 1, 0)) return centered;

  // Follow the first substantial silhouette down to its widest connected span.
  let crown = -1;
  let left = 0;
  let right = side;
  for (let y = 0; y < 48 && (crown < 0 || y <= crown + 9); y++) {
    let start = 0;
    for (let x = 0; x <= side; x++) {
      if (x < side && !background(x, y)) continue;
      const width = x - start;
      if (width >= 8 && start < right && x > left && (crown < 0 || width > right - left)) {
        if (crown < 0) crown = y;
        left = start;
        right = x;
      }
      start = x + 1;
    }
  }
  if (crown < 3 || right - left < 12) return centered;
  // A broad, flat top with vertical sides is usually an icon. Perch the
  // brim on its upper-right corner without covering the artwork inside.
  if (isWideIcon(background, left, right, crown)) {
    const size = clamp(right - left + 6, 36, 46);
    const x = clamp(2 * right - 12, 40, 88);
    const y = Math.max(2 * crown - 5, 22);
    return { x, y, size, tilt: 22 };
  }
  const size = clamp(Math.round((right - left) * 2.4), 42, 94);
  const inset = Math.ceil(size * 0.45) + 3;
  const x = clamp(left + right + Math.round(size * 0.08), inset, 128 - inset);
  const y = Math.max(2 * crown, Math.ceil(size * 0.33 + 4 + (x - 64) ** 2 / 100));
  return { x, y, size };
}

async function hatOverlay(source: Sharp) {
  const pixels = await source
    .resize(side, side)
    .toColourspace("srgb")
    .ensureAlpha()
    .raw()
    .toBuffer();
  const placement = silhouette(pixels);
  const { x, y, size } = placement;
  if ("tilt" in placement) {
    // Rotate the original paths before rasterizing to keep the pixel edges crisp.
    const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${grid}" height="${grid}">
      <g transform="translate(${x} ${y}) rotate(${placement.tilt}) scale(${size / 56}) translate(-28 -18)">
        ${sticker}
      </g>
    </svg>`;
    return { input: Buffer.from(overlay), left: 0, top: 0 };
  }
  const height = Math.round((size * 36) / 56);
  const input = await sharp(Buffer.from(sticker))
    .resize(size, height, { fit: "fill", kernel: sharp.kernel.nearest })
    .png()
    .toBuffer();
  return { input, left: x - Math.round(size / 2), top: y - Math.round(height / 2) };
}

// Match commit-overflow-website/src/lib/cover.ts makePfp, including float32 rounding.
const grid = 128;
const palette = [0x0d0d0d, 0x205c34, 0x46bd66, 0xa4ffbb] as const;

function atkinson(gray: Buffer) {
  const values = Float32Array.from(gray, (g) => g / 255);
  const rgb = Buffer.alloc(grid * grid * 3);
  const spread = (x: number, y: number, error: number) => {
    if (x < 0 || x >= grid || y >= grid) return;
    const index = y * grid + x;
    values[index] = (values[index] ?? 0) + error;
  };
  for (const [i, value] of values.entries()) {
    const x = i % grid;
    const y = Math.floor(i / grid);
    const tone = clamp(Math.round(value * 3), 0, 3);
    rgb.writeUIntBE(palette[tone] ?? palette[0], i * 3, 3);
    // Atkinson passes six eighths of the error to still-unvisited neighbors.
    const error = (value - tone / 3) / 8;
    spread(x + 1, y, error);
    spread(x + 2, y, error);
    spread(x - 1, y + 1, error);
    spread(x, y + 1, error);
    spread(x + 1, y + 1, error);
    spread(x, y + 2, error);
  }
  return rgb;
}

interface HatOptions {
  santaHat: boolean;
  hatOffsetX?: number | undefined;
  hatOffsetY?: number | undefined;
  hatRotationDegrees?: number | undefined;
  hatSizeChangePercent?: number | undefined;
  resetHat?: boolean | undefined;
  resetHatPosition?: boolean | undefined;
}

// Keep the two layers separate. A member can set the finished PNG as their
// Discord avatar between turns, so downloading it again would bake in a hat.
const image = z.base64().max(100_000);
const coordinate = z.int().min(0).max(512);
export const hatEditSchema = z.object({
  base: image,
  sticker: image,
  initialLeft: coordinate,
  initialTop: coordinate,
  width: coordinate.positive(),
  height: coordinate.positive(),
  horizontal: z.int().min(-512).max(512),
  vertical: z.int().min(-512).max(512),
  rotation: z.number().min(-360).max(360).default(0),
  scale: z.number().min(0.25).max(3).default(1),
});
type HatEdit = z.output<typeof hatEditSchema>;

async function prepareHat(source: Sharp, base: Sharp): Promise<HatEdit> {
  const overlay = await hatOverlay(source);
  // The tilted SVG fills the whole canvas. Remove transparent padding so
  // edge limits follow the visible sticker, including the pom-pom.
  const { data, info } = await sharp(overlay.input)
    .trim({ threshold: 1, lineArt: true })
    .png()
    .toBuffer({ resolveWithObject: true });
  const scale = 512 / grid;
  const initialLeft = (overlay.left - (info.trimOffsetLeft ?? 0)) * scale;
  const initialTop = (overlay.top - (info.trimOffsetTop ?? 0)) * scale;
  const width = info.width * scale;
  const height = info.height * scale;
  // Scale before compositing so even a one-pixel nudge preserves hard dot edges.
  const input = await sharp(data)
    .resize(width, height, { kernel: sharp.kernel.nearest })
    .png()
    .toBuffer();
  return {
    base: (await base.png().toBuffer()).toString("base64"),
    sticker: input.toString("base64"),
    initialLeft,
    initialTop,
    width,
    height,
    horizontal: 0,
    vertical: 0,
    rotation: 0,
    scale: 1,
  };
}

/** Transform the saved original so repeated edits and resets preserve the pixel art. */
async function transformSticker(edit: HatEdit, rotation: number, requestedScale: number) {
  const original = Buffer.from(edit.sticker, "base64");
  if (rotation === 0 && requestedScale === 1) {
    return { input: original, width: edit.width, height: edit.height, scale: 1 };
  }
  const rotated = await sharp(original, { limitInputPixels: 512 * 512 })
    .rotate(rotation, { background: "#00000000" })
    .png()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = rotated.info;
  const scale = clamp(requestedScale, 0.25, Math.min(3, 512 / width, 512 / height));
  const targetWidth = Math.round(width * scale);
  const targetHeight = Math.round(height * scale);
  const input =
    scale === 1
      ? rotated.data
      : await sharp(rotated.data)
          .resize(targetWidth, targetHeight, { fit: "fill", kernel: sharp.kernel.nearest })
          .png()
          .toBuffer();
  return { input, width: targetWidth, height: targetHeight, scale };
}

async function compositeHat(edit: HatEdit, options: HatOptions) {
  const resetPosition = options.resetHat || options.resetHatPosition;
  const horizontal = resetPosition ? 0 : edit.horizontal + (options.hatOffsetX ?? 0);
  const vertical = resetPosition ? 0 : edit.vertical + (options.hatOffsetY ?? 0);
  const rotation = options.resetHat ? 0 : (edit.rotation + (options.hatRotationDegrees ?? 0)) % 360;
  const requestedScale = options.resetHat
    ? 1
    : edit.scale * (1 + (options.hatSizeChangePercent ?? 0) / 100);
  const layer = await transformSticker(edit, rotation, requestedScale);
  // Anchor transformations at the original center, including after a nudge.
  const originLeft = edit.initialLeft + Math.round((edit.width - layer.width) / 2);
  const originTop = edit.initialTop + Math.round((edit.height - layer.height) / 2);
  const left = clamp(originLeft + horizontal, 0, 512 - layer.width);
  const top = clamp(originTop + vertical, 0, 512 - layer.height);
  const input = layer.input;
  const body = await sharp(Buffer.from(edit.base, "base64"), { limitInputPixels: grid * grid })
    .resize(512, 512, { kernel: sharp.kernel.nearest })
    .composite([{ input, left, top, limitInputPixels: 512 * 512 }])
    .png({ palette: true })
    .toBuffer();
  const updated = {
    ...edit,
    rotation,
    scale: layer.scale,
    horizontal: left - originLeft,
    vertical: top - originTop,
  };
  return {
    body,
    hatOffsetX: updated.horizontal,
    hatOffsetY: updated.vertical,
    hatRotationFromOriginal: rotation,
    hatSizePercentOfOriginal: Math.round(layer.scale * 100),
    sizeLimited: layer.scale !== requestedScale,
    positionLimited: updated.horizontal !== horizontal || updated.vertical !== vertical,
    edit: updated,
  };
}

function invalidPicture() {
  return new UpstreamError({
    service: "Discord avatar",
    status: 502,
    detail: "Expected a valid PNG",
  });
}

/** Apply a relative adjustment to the saved image and sticker layers. */
export function moveHat(edit: HatEdit, options: HatOptions) {
  return Result.tryPromise({
    try: () => compositeHat(edit, options),
    catch: invalidPicture,
  });
}

async function dither(source: Sharp, options: HatOptions) {
  const gray = await source
    .clone()
    .resize(grid, grid, { fit: "cover" })
    .flatten({ background: "#0d0d0d" })
    .greyscale()
    .normalise()
    .raw()
    .toBuffer();
  const base = sharp(atkinson(gray), { raw: { width: grid, height: grid, channels: 3 } });
  if (options.santaHat) return compositeHat(await prepareHat(source, base), options);
  const body = await base
    .resize(512, 512, { kernel: sharp.kernel.nearest })
    .png({ palette: true })
    .toBuffer();
  return { body, edit: undefined, hatOffsetX: undefined, hatOffsetY: undefined };
}

export type RenderedPfp = Awaited<ReturnType<typeof dither>>;

/** Decode a Discord PNG and render a 512-pixel avatar, optionally with editable layers. */
export async function renderPfp(bytes: Buffer, options: HatOptions) {
  const result = await Result.tryPromise({
    try: async () => {
      const source = sharp(bytes, { limitInputPixels: 1024 * 1024, failOn: "error" }).rotate();
      if ((await source.metadata()).format !== "png") return Result.err(invalidPicture());
      return Result.ok(await dither(source, options));
    },
    catch: invalidPicture,
  });
  return Result.flatten(result);
}
