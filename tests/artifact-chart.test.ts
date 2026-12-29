/** @fileoverview Charts must stay legible, local and safe to open in a browser or spreadsheet. */
import { expect, test } from "bun:test";

import { chartFiles, chartInput } from "../agent/lib/artifact-chart.ts";
import { wireNull } from "../shared/wire.ts";

const base = {
  title: "Hack Night attendance",
  alt: "Attendance ranged from 8 to 40.",
  source: "Door counts",
  period: "January",
  rows: [
    { x: 1, y: 8 },
    { x: 2, y: 40 },
  ],
};

for (const type of [
  "bar",
  "stacked-bar",
  "histogram",
  "donut",
  "line",
  "area",
  "scatter",
  "heatmap",
] as const)
  test("render " + type + " as a preview, a vector, and its original data", async () => {
    const rows =
      type === "heatmap" ? base.rows.map((item) => ({ ...item, value: item.y })) : base.rows;
    const files = await chartFiles({ ...base, type, rows });
    expect(files.map((item) => item.name)).toEqual(["chart.png", "chart.svg", "chart.csv"]);
    expect(files.every((item) => item.bytes.length > 0 && item.bytes.length <= 1024 * 1024)).toBe(
      true,
    );
    const [preview, vector, table] = files;
    expect(preview?.description).toBe(base.alt);
    expect(preview?.bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(preview?.bytes.readUInt32BE(16)).toBe(1200);
    expect(preview?.bytes.readUInt32BE(20)).toBe(720);
    expect(vector?.bytes.toString()).toContain(base.title);
    expect(vector?.bytes.toString()).toContain(base.source);
    expect(vector?.bytes.toString()).not.toMatch(/NaN|Infinity|undefined/iu);
    expect(table?.bytes.toString()).toContain('"2","40"');
  });

test("missing values stay blank and break the line", async () => {
  const [, svg, csv] = await chartFiles({
    ...base,
    type: "line",
    rows: [
      { x: "Mon", y: -1 },
      { x: "Tue", y: wireNull },
      { x: "Wed", y: 2 },
    ],
  });
  expect(csv?.bytes.toString()).toContain('"Tue","","",""');
  expect(svg?.bytes.toString()).not.toContain("<path");
  expect(svg?.bytes.toString().match(/<circle/gu)).toHaveLength(2);
});

test("untrusted cells cannot inject markup or spreadsheet formulas", async () => {
  const [, svg, csv] = await chartFiles({
    ...base,
    type: "bar",
    source: "</text><script>alert(1)</script>",
    title: "A & B",
    rows: [{ x: "   =1+2", y: -3, series: '@foo"bar' }],
  });
  expect(svg?.bytes.toString()).not.toContain("<script");
  expect(svg?.bytes.toString()).toContain("&lt;script&gt;");
  expect(svg?.bytes.toString()).toContain("A &amp; B");
  expect(csv?.bytes.toString()).toContain(`"'=1+2","-3","'@foo""bar"`);
});

test("require unambiguous observations and reject active fields", async () => {
  for (const supplied of [
    { type: "bar", rows: [...base.rows, ...base.rows] },
    { type: "area", rows: [{ x: "Jan", y: "10" }] },
    { type: "scatter", rows: [{ x: "Jan", y: 10 }] },
    { type: "bar", rows: Array.from({ length: 25 }, (_, x) => ({ x, y: 1 })) },
    { type: "heatmap" },
    {
      type: "histogram",
      rows: [
        { x: 1, y: 2 },
        { x: 1 + Number.EPSILON, y: 2 },
      ],
    },
    { type: "donut", rows: [{ x: 1, y: 0 }] },
    { type: "line", title: "malformed\u0000title" },
    { type: "line", subtitle: "unsupported" },
    { type: "line", rows: [{ x: "Jan", y: 5, href: "https://example.org" }] },
    { type: "line", rows: [{ x: 1, y: Infinity }] },
  ])
    expect(chartInput.safeParse({ ...base, ...supplied }).success).toBe(false);
  expect(await chartFiles({ ...base, type: "line", rows: [] })).toEqual([]);
});
