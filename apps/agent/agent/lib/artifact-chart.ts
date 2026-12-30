/** @fileoverview Render the same bounded local data for Discord, vector editing and spreadsheets. */

import { Result } from "better-result";
import { z } from "zod";

const label = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .refine((text) => text.isWellFormed() && !/[\p{Cc}\p{Cf}\uFFFE\uFFFF]/u.test(text));
const reading = z
  .number()
  .min(-1e12)
  .max(1e12)
  .refine((value) => !value || Math.abs(value) >= 1e-9);
const measure = z.union([label, reading]);
const row = z.strictObject({
  x: measure,
  y: measure
    .nullable()
    .describe("Numeric observation, missing observation, or a heatmap row label"),
  series: label.max(22).optional(),
  value: reading.optional().describe("Required for heatmap cells only"),
});
const request = z.strictObject({
  type: z.enum(["bar", "stacked-bar", "line", "area", "scatter", "histogram", "heatmap", "donut"]),
  title: label.max(52),
  alt: z
    .string()
    .trim()
    .min(1)
    .max(450)
    .refine((text) => text.isWellFormed() && !/[\p{Cc}\p{Cf}\uFFFE\uFFFF]/u.test(text)),
  source: label,
  period: label.max(30).optional(),
  xLabel: label.optional(),
  yLabel: label.optional(),
  unit: z.enum(["number", "count", "percentage", "currency"]).optional(),
  theme: z.enum(["light", "dark"]).optional(),
  bins: z.int().min(2).max(20).optional(),
  rows: z
    .array(row)
    .min(1)
    .max(512)
    .describe(
      "In display order. Use numeric x for scatter and histogram. Histogram counts x values, ignoring y.",
    ),
});
type Chart = z.output<typeof request>;
type Row = z.output<typeof row>;

/** A rounded histogram edge must not merge two adjacent intervals. */
function distinctEdges(rows: Row[], bins: number) {
  const observations = rows.map((entry) => Number(entry.x));
  const first = Math.min(...observations);
  const last = Math.max(...observations);
  if (first === last) return true;
  const step = (last - first) / bins;
  return new Set(Array.from({ length: bins + 1 }, (_, i) => first + i * step)).size === bins + 1;
}

function validRows({ rows, type, bins }: Chart) {
  const categories = new Set(rows.map((item) => String(item.x)));
  const names = new Set(rows.map((item) => item.series));
  if (names.size > 4 || (names.size > 1 && names.has(undefined))) return false;
  if (type === "heatmap")
    return (
      names.size === 1 &&
      categories.size <= 14 &&
      new Set(rows.map((item) => String(item.y))).size <= 10 &&
      rows.every((item) => item.y != undefined && item.value !== undefined) &&
      new Set(rows.map((item) => JSON.stringify([String(item.x), String(item.y)]))).size ===
        rows.length
    );
  if (rows.some((item) => item.value !== undefined || z.string().safeParse(item.y).success))
    return false;
  if (type === "histogram" || type === "scatter")
    return (
      rows.every((item) => Number.isFinite(item.x)) &&
      (type === "histogram"
        ? distinctEdges(rows, bins ?? 8)
        : rows.some((item) => Number.isFinite(item.y)))
    );
  if (type === "donut")
    return (
      names.size === 1 &&
      rows.length <= 8 &&
      categories.size === rows.length &&
      rows.every((item) => Number(item.y) > 0)
    );
  const bars = type === "bar" || type === "stacked-bar";
  return (
    categories.size <= (bars ? 24 : 100) &&
    rows.some((item) => Number.isFinite(item.y)) &&
    new Set(rows.map((item) => JSON.stringify([item.series, String(item.x)]))).size === rows.length
  );
}

export const chartInput = request.refine(validRows, {
  path: ["rows"],
  message:
    "Use distinct numeric observations per category and series. Limit series to four, bars to 24 categories, donut to eight positive values and heatmaps to 14×10 named cells.",
});
const colors = ["#6bdcb7", "#f8c85c", "#b39aff", "#ff937d"];
const strokes = ["#00795f", "#aa5c00", "#6543bb", "#bf4737"];
const width = 990;
const height = 370;

function escape(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function shorten(text: string, limit: number) {
  const letters = Array.from(text);
  return letters.length <= limit ? text : letters.slice(0, limit - 1).join("") + "…";
}

function palette(spec: Chart) {
  const light = spec.theme === "light";
  return {
    bg: light ? "#fcfbf7" : "#121719",
    fg: light ? "#1b2b2a" : "#f8f8ef",
    muted: light ? "#53645e" : "#b1bfbb",
    rule: light ? "#dbdfd9" : "#344244",
    colors: light ? strokes : colors,
  };
}

function text(
  x: number,
  y: number,
  content: string,
  fill: string,
  [size = 16, anchor = "start", weight = 400]: [number?, string?, number?] = [],
) {
  return `<text x="${x}" y="${y}" fill="${fill}" text-anchor="${anchor}" font-size="${size}" font-weight="${weight}">${escape(content)}</text>`;
}
function rect(x: number, y: number, w: number, h: number, fill: string) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" rx="2"/>`;
}
function format(value: number, unit?: Chart["unit"]) {
  return (
    (unit === "currency" ? "$" : "") +
    new Intl.NumberFormat("en-US", {
      maximumSignificantDigits: 4,
      notation: Math.abs(value) >= 10_000 ? "compact" : "standard",
    }).format(value) +
    (unit === "percentage" ? "%" : "")
  );
}

function frequency(spec: Chart): Row[] {
  const values = spec.rows.map((item) => Number(item.x));
  const low = Math.min(...values);
  const high = Math.max(...values);
  const count = low === high ? 1 : (spec.bins ?? 8);
  const step = (high - low || 1) / count;
  const names = [...new Set(spec.rows.map((item) => item.series))];
  return names.flatMap((series) => {
    const bins = Array.from({ length: count }, () => 0);
    for (const item of spec.rows) {
      if (item.series !== series) continue;
      const index = Math.min(count - 1, Math.floor((Number(item.x) - low) / step));
      bins[index] = (bins[index] ?? 0) + 1;
    }
    return bins.map((y, index) => ({ x: String(low + step * index), y, series }));
  });
}

function ring(spec: Chart) {
  const style = palette(spec);
  const total = spec.rows.reduce((sum, item) => sum + Number(item.y), 0);
  let angle = -Math.PI / 2;
  const point = (a: number) => [240 + 145 * Math.cos(a), 180 + 145 * Math.sin(a)].join(" ");
  const slices = spec.rows.map((item, index) => {
    const color =
      style.colors[index] ?? ["#4a9dda", "#ee83c1", "#8dad4e", "#c5956d"][index - 4] ?? style.fg;
    const size = Number(item.y) / total;
    const next = angle + 2 * Math.PI * size;
    const edge =
      spec.rows.length === 1
        ? `<circle cx="240" cy="180" r="145" fill="none" stroke="${color}" stroke-width="64"/>`
        : `<path d="M${point(angle)} A145 145 0 ${Number(size > 0.5)} 1 ${point(next)}" fill="none" stroke="${color}" stroke-width="64"/>`;
    angle = next;
    const y = 180 + (index - (spec.rows.length - 1) / 2) * 44;
    return (
      edge +
      rect(510, y - 14, 15, 15, color) +
      text(542, y, shorten(String(item.x), 22), style.fg, [18]) +
      text(970, y, format(Number(item.y), spec.unit), style.fg, [18, "end", 600])
    );
  });
  return (
    slices.join("") +
    text(240, 165, "TOTAL", style.muted, [16, "middle", 600]) +
    text(240, 207, format(total, spec.unit), style.fg, [30, "middle", 600])
  );
}

function heatmap(spec: Chart) {
  const style = palette(spec);
  const xs = [...new Set(spec.rows.map((item) => String(item.x)))];
  const ys = [...new Set(spec.rows.map((item) => String(item.y)))];
  const values = spec.rows.map((item) => Number(item.value));
  const low = Math.min(...values);
  const high = Math.max(...values);
  const w = width / xs.length;
  const h = height / ys.length;
  const marks = spec.rows.map((item) => {
    const value = Number(item.value);
    const opacity = 0.1 + (0.4 * (value - low)) / (high - low || 1);
    const x = xs.indexOf(String(item.x)) * w;
    const y = ys.indexOf(String(item.y)) * h;
    return (
      `<g opacity="${opacity}">${rect(x + 1, y + 1, w - 2, h - 2, style.colors[0] ?? style.fg)}</g>` +
      text(x + w / 2, y + h / 2 + 5, format(value, spec.unit), style.fg, [13, "middle"])
    );
  });
  return (
    marks.join("") +
    xs
      .map((name, i) =>
        text((i + 0.5) * w, height + 28, shorten(name, Math.floor(w / 11)), style.muted, [
          15,
          "middle",
        ]),
      )
      .join("") +
    ys
      .map((name, i) => text(-14, (i + 0.5) * h + 5, shorten(name, 12), style.muted, [15, "end"]))
      .join("")
  );
}

function dimensions(spec: Chart) {
  const rows = spec.type === "histogram" ? frequency(spec) : spec.rows;
  const scatter = spec.type === "scatter";
  const stacked = spec.type === "stacked-bar";
  const categories = [...new Set(rows.map((item) => String(item.x)))];
  const names = [...new Set(rows.map((item) => item.series))];
  const groupWidth = width / categories.length;
  const bar = Math.min(54, (groupWidth * 0.72) / (stacked ? 1 : names.length));
  const readings = rows.map((item) => Number(item.y));
  const totals = new Map<string, number>();
  function stack(item: Row) {
    const key = JSON.stringify([String(item.x), Number(item.y) < 0]);
    const before = totals.get(key) ?? 0;
    totals.set(key, before + Number(item.y));
    return before;
  }
  if (stacked) rows.forEach(stack);
  const floor = Math.min(0, ...readings, ...totals.values());
  const ceiling = Math.max(0, ...readings, ...totals.values()) || Number(floor >= 0);
  const interval = (ceiling - floor) / 5;
  const magnitude = 10 ** Math.floor(Math.log10(interval));
  const step =
    ([1, 2, 2.5, 5, 10].find((factor) => factor * magnitude >= interval) ?? 10) * magnitude;
  const first = Math.floor(floor / step);
  const last = Math.ceil(ceiling / step);
  const low = first * step;
  const high = last * step;
  const ticks = Array.from({ length: last - first + 1 }, (_, index) => (first + index) * step);
  totals.clear();
  const scale = (value: number) => (height * (high - value)) / (high - low);
  const xs = categories.map(Number);
  const start = Math.min(...xs);
  const end = Math.max(...xs);
  const px = (v: number) => (end === start ? width / 2 : ((v - start) * width) / (end - start));
  return {
    rows,
    scatter,
    stacked,
    categories,
    names,
    groupWidth,
    bar,
    stack,
    scale,
    ticks,
    start,
    end,
    px,
  };
}

type Plot = ReturnType<typeof dimensions>;

function cartesian(spec: Chart) {
  const layout = dimensions(spec);
  const { ticks, scale, categories, start, end, scatter, groupWidth, names } = layout;
  const style = palette(spec);
  const unit = spec.type === "histogram" ? "count" : spec.unit;
  const marks = ticks.map((reading) => {
    const y = scale(reading);
    return (
      rect(0, y, width, 1, style.rule) +
      text(-16, y + 5, format(reading, unit), style.muted, [15, "end"])
    );
  });
  const spacing = Math.ceil(categories.length / 10);
  const labels = scatter
    ? Array.from({ length: end === start ? 1 : 6 }, (_, i) =>
        format(start + ((end - start) * i) / 5),
      )
    : categories;
  labels.forEach((name, i) => {
    if (!scatter && i % spacing) return;
    const x = scatter ? (end === start ? width / 2 : (i * width) / 5) : (i + 0.5) * groupWidth;
    marks.push(text(x, height + 28, shorten(name, 10), style.muted, [14, "middle"]));
  });
  return marks.join("") + names.map((entry, index) => series(spec, layout, entry, index)).join("");
}
function series(spec: Chart, layout: Plot, name: string | undefined, index: number) {
  const marks = [];
  const style = palette(spec);
  const { rows, scatter, categories, groupWidth, scale, px } = layout;
  const color = style.colors[index] ?? style.fg;
  if (name)
    marks.push(
      rect(index * 250, -45, 12, 12, color) + text(index * 250 + 21, -33, name, style.muted),
    );
  const matching = rows.filter((item) => item.series === name);
  const points = new Map(matching.map((item) => [String(item.x), item]));
  let last = "";
  const source = scatter ? matching : categories.map((key) => points.get(key));
  for (const [i, item] of source.entries()) {
    if (!item || !Number.isFinite(item.y)) {
      last = "";
      continue;
    }
    const x = scatter ? px(Number(item.x)) : (i + 0.5) * groupWidth;
    const y = scale(Number(item.y));
    if (spec.type === "area" || spec.type === "line" || scatter) {
      if (last && spec.type === "area")
        marks.push(
          `<path d="M${last} L${x} ${y} V${scale(0)} H${x - groupWidth}Z" fill="${color}" fill-opacity=".17"/>`,
        );
      if (last && !scatter)
        marks.push(`<path d="M${last} L${x} ${y}" stroke="${color}" stroke-width="4"/>`);
      marks.push(`<circle cx="${x}" cy="${y}" r="5" fill="${color}"/>`);
      last = x + " " + y;
    } else {
      marks.push(column(layout, item, index, x, color));
    }
  }
  return marks.join("");
}

function column(layout: Plot, item: Row, index: number, x: number, color: string) {
  const { stacked, stack, scale, bar, names } = layout;
  const before = stacked ? stack(item) : 0;
  const x0 = stacked ? x - bar / 2 : x + bar * (index - names.length / 2);
  const y0 = scale(before);
  const y1 = scale(before + Number(item.y));
  return rect(x0, Math.min(y0, y1), bar, Math.abs(y1 - y0), color);
}

function vector(spec: Chart) {
  const style = palette(spec);
  const plot =
    spec.type === "donut" ? ring(spec) : spec.type === "heatmap" ? heatmap(spec) : cartesian(spec);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="720" font-family="DejaVu Sans, Helvetica, sans-serif">
    <title>${escape(spec.title)}</title><desc>${escape(spec.alt)}</desc>
    ${rect(0, 0, 1200, 720, style.bg)}
    ${text(46, 49, "PURDUE HACKERS   /   DATA", style.colors[0] ?? style.fg, [16, "start", 700])}
    ${text(1154, 49, spec.period ?? "", style.muted, [16, "end"])}
    ${text(46, 103, spec.title, style.fg, [spec.title.length > 43 ? 26 : 32, "start", 700])}
    <g transform="translate(145 194)">${plot}</g>
    ${text(640, 630, spec.xLabel ?? "", style.muted, [16, "middle"])}
    <g transform="translate(28 378) rotate(-90)">${text(0, 0, shorten(spec.yLabel ?? "", 38), style.muted, [16, "middle"])}</g>
    ${rect(46, 652, 1108, 1, style.rule)}
    ${text(46, 690, "Source  ·  " + spec.source, style.muted)}
  </svg>`;
}

/** Spreadsheet programs run formulas even in quoted cells. Escape each text field first. */
function csv(rows: Row[]) {
  const cell = (value: Row["y"] | undefined) => {
    const string = z.string().safeParse(value);
    const valueText = String(value ?? "");
    const prefix = string.success && /^[=+@-]/u.test(valueText) ? "'" : "";
    return '"' + prefix + valueText.replaceAll('"', '""') + '"';
  };
  return [
    "x,y,series,value",
    ...rows.map((item) => [item.x, item.y, item.series, item.value].map(cell).join(",")),
  ].join("\r\n");
}

/** The caller stages the three files as one private tool result. */
export async function chartFiles(requested: Chart) {
  const parsed = chartInput.safeParse(requested);
  if (!parsed.success) return [];
  const input = parsed.data;
  const svg = Buffer.from(vector(input));
  const result = await Result.tryPromise(async () => {
    const { default: sharp } = await import("sharp");
    return sharp(svg, { limitInputPixels: 1200 * 720 })
      .png()
      .toBuffer();
  });
  if (Result.isError(result)) return [];
  const png = result.value;
  return [
    { name: "chart.png", bytes: png, description: input.alt },
    { name: "chart.svg", bytes: svg, description: "Vector chart · " + input.title },
    {
      name: "chart.csv",
      bytes: Buffer.from(csv(input.rows)),
      description: "Source data · " + input.title,
    },
  ];
}
