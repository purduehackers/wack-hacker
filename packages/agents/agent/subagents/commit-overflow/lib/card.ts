import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";

import { INTER_FONT_BASE64 } from "../../../lib/charts/font-data.ts";
import { FIRA_CODE_BASE64 } from "./fira-code.ts";
import type { Profile } from "./site.ts";

/**
 * A builder's Commit Overflow card: who they are, what they're building, and
 * one green block per update on each season day. The palette and type follow
 * commit.purduehackers.com, so the card reads as part of the site.
 */

const WIDTH = 1200;
const HEIGHT = 675;
const PAD = 64;
const INNER = WIDTH - PAD * 2;
const COLOR = {
  bg: "#0d0d0d",
  fg: "#f5f5f5",
  muted: "#a6a6a6",
  line: "#383838",
  faint: "#1f1f1f",
  green: "#56e878",
  pine: "#205c34",
};
// Fira Code advances every glyph 600/1000 em, so widths are exact.
const ADVANCE = 0.6;
const MAX_SEGMENTS = 7;

export type CardInput = Pick<
  Profile,
  | "season"
  | "handle"
  | "displayName"
  | "title"
  | "description"
  | "page"
  | "start"
  | "end"
  | "today"
  | "activity"
  | "stats"
  | "updates"
  | "goal"
>;

let fontsReady: Promise<string[]> | undefined;

function bundledFonts(): Promise<string[]> {
  fontsReady ??= Promise.all(
    [
      ["wack-fira-code-v1.ttf", FIRA_CODE_BASE64],
      ["wack-inter-v1.ttf", INTER_FONT_BASE64],
    ].map(async ([name = "", data = ""]) => {
      const path = join(tmpdir(), name);
      await writeFile(path, Buffer.from(data, "base64"), { mode: 0o600 });
      return path;
    }),
  );
  return fontsReady;
}

const escape = (text: string) =>
  text.replace(
    /[&<>"']/gu,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );

/**
 * Neither bundled font draws emoji, astral-plane symbols or control characters,
 * so drop them rather than show boxes. What remains is one UTF-16 unit per
 * glyph, which keeps `length` and `slice` exact below.
 */
const printable = (text: string) =>
  text
    .replace(/\p{Extended_Pictographic}|\p{Cc}|\u200d|\ufe0f|[\u{10000}-\u{10ffff}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

const columns = (size: number, width: number) => Math.floor(width / (size * ADVANCE));

function fit(line: string, size: number, width: number) {
  const max = columns(size, width);
  return line.length > max ? line.slice(0, max - 1).trimEnd() + "…" : line;
}

function wrap(paragraph: string, size: number, width: number, maxLines: number) {
  const max = columns(size, width);
  const out: string[] = [];
  let current = "";
  for (const word of paragraph.split(" ")) {
    const candidate = current ? current + " " + word : word;
    if (candidate.length <= max) {
      current = candidate;
      continue;
    }
    if (current) out.push(current);
    current = word;
    if (out.length === maxLines) break;
  }
  if (out.length < maxLines && current) out.push(current);
  const kept = out.slice(0, maxLines).map((row) => fit(row, size, width));
  const last = kept.at(-1);
  if (last !== undefined && kept.join(" ").length < paragraph.length && !last.endsWith("…")) {
    kept[kept.length - 1] = last.length < max ? last + "…" : last.slice(0, max - 1) + "…";
  }
  return kept;
}

interface TextStyle {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly fill: string;
  readonly anchor?: "middle" | "end";
}

const label = (content: string, { x, y, size, fill, anchor }: TextStyle): string =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}"${anchor ? ` text-anchor="${anchor}"` : ""}>${escape(content)}</text>`;

const month = (day: string) =>
  new Date(day + "T12:00:00Z")
    .toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
    .toUpperCase();

function graph(input: CardInput, top: number, height: number) {
  const parts: string[] = [];
  const count = input.activity.length;
  const column = INNER / count;
  const gap = Math.min(8, column * 0.2);
  const bar = column - gap;
  const segment = (height - (MAX_SEGMENTS - 1) * 4) / MAX_SEGMENTS;
  const bottom = top + height;
  input.activity.forEach(({ day, updates }, i) => {
    const x = PAD + i * column + gap / 2;
    if (updates === 0) {
      const color = day > input.today ? COLOR.faint : COLOR.line;
      parts.push(`<rect x="${x}" y="${bottom - 2}" width="${bar}" height="2" fill="${color}"/>`);
    }
    for (let s = 0; s < Math.min(updates, MAX_SEGMENTS); s++) {
      const y = bottom - (s + 1) * segment - s * 4;
      parts.push(
        `<rect x="${x}" y="${y}" width="${bar}" height="${segment}" fill="${COLOR.green}"/>`,
      );
    }
    if (updates > MAX_SEGMENTS) {
      parts.push(
        label(`+${updates - MAX_SEGMENTS}`, {
          x: x + bar / 2,
          y: top - 10,
          size: 14,
          fill: COLOR.green,
          anchor: "middle",
        }),
      );
    }
    if (day === input.today) {
      parts.push(
        `<rect x="${x}" y="${bottom + 10}" width="${bar}" height="4" fill="${COLOR.pine}"/>`,
      );
    }
  });
  const labels = bottom + 40;
  parts.push(label(month(input.start), { x: PAD, y: labels, size: 16, fill: COLOR.muted }));
  parts.push(
    label(month(input.end), {
      x: WIDTH - PAD,
      y: labels,
      size: 16,
      fill: COLOR.muted,
      anchor: "end",
    }),
  );
  return parts.join("");
}

function badgeCells(x: number, y: number, done: number, goal: number) {
  const cells: string[] = [];
  for (let i = 0; i < goal; i++) {
    const filled = i < done;
    cells.push(
      filled
        ? `<rect x="${x + i * 22}" y="${y}" width="16" height="16" fill="${COLOR.green}"/>`
        : `<rect x="${x + i * 22 + 1}" y="${y + 1}" width="14" height="14" fill="none" stroke="${COLOR.line}" stroke-width="2"/>`,
    );
  }
  return cells.join("");
}

function seasonDay(input: CardInput) {
  if (input.today < input.start) return `STARTS ${month(input.start)}`;
  if (input.today > input.end) return "SEASON OVER";
  const index = input.activity.findIndex((a) => a.day === input.today);
  return `DAY ${index + 1} OF ${input.activity.length}`;
}

export function cardSvg(input: CardInput, avatar?: Buffer) {
  const title = fit(printable(input.title) || input.handle, 44, WIDTH - PAD - 224);
  const name = printable(input.displayName ?? "");
  const byline = fit(`@${input.handle}${name ? " · " + name : ""}`, 22, WIDTH - PAD - 224);
  const description = wrap(printable(input.description), 22, INNER, 2);
  const days = Math.min(input.stats.total, input.goal);
  const earned = input.stats.total >= input.goal;
  const url = input.page.replace(/^https:\/\//u, "");
  const avatarImage = avatar
    ? `<image x="${PAD}" y="${PAD}" width="128" height="128" href="data:image/png;base64,${avatar.toString("base64")}"/>`
    : `<rect x="${PAD}" y="${PAD}" width="128" height="128" fill="${COLOR.pine}"/>`;
  const stats = [
    {
      x: PAD,
      label: earned ? "BADGE EARNED" : "BADGE",
      value: `${input.stats.total}/${input.goal} days`,
      extra: badgeCells(PAD + 186, 568, days, input.goal),
    },
    {
      x: 520,
      label: "STREAK",
      value: `${input.stats.current}d · best ${input.stats.longest}d`,
    },
    { x: 860, label: "UPDATES", value: String(input.updates) },
  ];
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="Fira Code, Inter">`,
    `<rect width="${WIDTH}" height="${HEIGHT}" fill="${COLOR.bg}"/>`,
    avatarImage,
    label(`▓▓ COMMIT OVERFLOW ${input.season}`, { x: 224, y: 84, size: 18, fill: COLOR.green }),
    label(title, { x: 224, y: 142, size: 44, fill: COLOR.fg }),
    label(byline, { x: 224, y: 184, size: 22, fill: COLOR.muted }),
    ...description.map((line, i) =>
      label(line, { x: PAD, y: 248 + i * 32, size: 22, fill: COLOR.muted }),
    ),
    graph(input, 318, 140),
    ...stats.flatMap((s) => [
      label(s.label, {
        x: s.x,
        y: 540,
        size: 16,
        fill: earned && s.x === PAD ? COLOR.green : COLOR.muted,
      }),
      label(s.value, { x: s.x, y: 586, size: 28, fill: COLOR.fg }),
      s.extra ?? "",
    ]),
    label(url, { x: PAD, y: 646, size: 16, fill: COLOR.muted }),
    label(seasonDay(input), { x: WIDTH - PAD, y: 646, size: 16, fill: COLOR.muted, anchor: "end" }),
    `</svg>`,
  ].join("");
}

/** Sixteen pixels of the builder's avatar, scaled up the way the site shows them. */
export async function pixelAvatar(bytes: Uint8Array) {
  const small = await sharp(bytes, { limitInputPixels: 1024 * 1024, animated: false })
    .resize(4, 4, { kernel: sharp.kernel.nearest })
    .png()
    .toBuffer();
  return await sharp(small).resize(128, 128, { kernel: sharp.kernel.nearest }).png().toBuffer();
}

export async function renderCard(input: CardInput, avatar?: Buffer) {
  const svg = cardSvg(input, avatar);
  const rendered = new Resvg(svg, {
    font: {
      fontFiles: await bundledFonts(),
      loadSystemFonts: false,
      defaultFontFamily: "Fira Code",
    },
  });
  return rendered.render().asPng();
}

export function cardAlt(input: CardInput) {
  return `Commit Overflow ${input.season} card for ${input.title} by @${input.handle}: ${input.stats.total} of ${input.goal} badge days, current streak ${input.stats.current}, ${input.updates} updates.`;
}
