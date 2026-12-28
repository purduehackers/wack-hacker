/** @fileoverview Use one layout for Discord previews and downloadable vector charts. */
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type InvalidInput, Transient, messageOf } from "@repo/shared/errors";
import { wireNull } from "@repo/shared/json";
import { Resvg } from "@resvg/resvg-js";
import { Result } from "better-result";
import { init } from "echarts";
import type { BarSeriesOption, EChartsOption, LineSeriesOption, SeriesOption } from "echarts";
import { z } from "zod";

import { chartPoints, fieldValue, invalidChart } from "./data.ts";
import type { ChartPoint } from "./data.ts";
import { INTER_FONT_BASE64 } from "./font-data.ts";
import type { ChartRow, ChartSpec } from "./spec.ts";

const PALETTE = [
  "#f6cb52",
  "#7ad9ba",
  "#b5a0ef",
  "#f78e79",
  "#70b8ef",
  "#e399ce",
  "#b7cf72",
  "#deab76",
  "#8bc8cb",
  "#cfb4aa",
  "#b4bce4",
  "#a9d1ba",
];
let fontReady: Promise<Result<string, Transient>> | undefined;

async function bundledFont(): Promise<Result<string, Transient>> {
  fontReady ??= Result.tryPromise({
    try: async () => {
      const path = join(tmpdir(), "wack-inter-v1.ttf");
      await writeFile(path, Buffer.from(INTER_FONT_BASE64, "base64"), { mode: 0o600 });
      return path;
    },
    catch: (cause) => new Transient({ operation: "prepare chart font", detail: messageOf(cause) }),
  });
  const ready = await fontReady;
  if (Result.isError(ready)) fontReady = undefined;
  return ready;
}

function commonOptions(spec: ChartSpec): EChartsOption {
  const dark = spec.theme === "dark";
  const text = dark ? "#f6f1e7" : "#24211d";
  const muted = dark ? "#aaa69d" : "#6b655c";
  const footer = [
    spec.source,
    spec.period,
    spec.timezone,
    spec.updatedAt ? `Updated ${spec.updatedAt}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    animation: false,
    backgroundColor: dark ? "#171715" : "#faf8f2",
    color: PALETTE,
    textStyle: { fontFamily: "Inter", color: text },
    title: [
      {
        text: "PURDUE HACKERS / DATA",
        left: 38,
        top: 24,
        textStyle: { color: dark ? "#f6cb52" : "#8c6200", fontSize: 12, fontWeight: 600 },
      },
      {
        text: spec.title,
        subtext: spec.subtitle ?? "",
        left: 38,
        top: 55,
        textStyle: {
          color: text,
          fontSize: 28,
          fontWeight: 600,
          width: spec.width - 80,
          overflow: "break",
        },
        subtextStyle: { color: muted, fontSize: 14 },
      },
    ],
    legend: { top: 116, textStyle: { color: muted }, itemWidth: 14, itemHeight: 9 },
    grid: { top: 165, left: 85, right: 50, bottom: 105, containLabel: true },
    graphic: [
      {
        type: "text",
        left: 40,
        bottom: 22,
        style: {
          text: footer,
          fill: muted,
          font: "12px Inter",
          width: spec.width - 80,
          overflow: "break",
        },
      },
    ],
  };
}

function histogram(
  points: readonly ChartPoint[],
  spec: ChartSpec,
): Result<ChartPoint[], InvalidInput> {
  const observations = points.map((datum) => Number(datum.x));
  const low = Math.min(...observations);
  const high = Math.max(...observations);
  if (!Number.isFinite(high - low)) return invalidChart("Histogram range exceeds numeric limits");
  const step = (high - low || 1) / spec.bins;
  if (step <= 0) return invalidChart("Histogram bins are too narrow");
  // Category keys must stay distinct for bars that are less than a tenth apart.
  const edges = Array.from({ length: spec.bins + 1 }, (_, index) => low + index * step);
  if (new Set(edges).size !== edges.length)
    return invalidChart("Histogram bins exceed numeric precision");
  const rounded = edges.map((value) => value.toFixed(1));
  const labels = new Set(rounded).size === rounded.length ? rounded : edges.map(String);
  const binsBySeries = new Map<string, number[]>();
  for (const datum of points) {
    const value = Number(datum.x);
    const group = spec.series ? datum.series : "Count";
    const counts = binsBySeries.get(group) ?? Array.from({ length: spec.bins }, () => 0);
    const index = Math.min(spec.bins - 1, Math.floor((value - low) / step));
    counts[index] = (counts[index] ?? 0) + 1;
    binsBySeries.set(group, counts);
  }
  return Result.ok(
    [...binsBySeries].flatMap(([group, counts]) =>
      counts.map((frequency, index) => ({
        x: `${labels[index]}–${labels[index + 1]}`,
        y: frequency,
        series: group,
      })),
    ),
  );
}

function cartesianOptions(points: readonly ChartPoint[], spec: ChartSpec): EChartsOption {
  const categories = [...new Set(points.map((datum) => datum.x))];
  const names = [...new Set(points.map((datum) => datum.series))];
  const gridColor = spec.theme === "dark" ? "#34342f" : "#e4dfd5";
  const series: SeriesOption[] = names.map((seriesName) => {
    const matching = points.filter((datum) => datum.series === seriesName);
    if (spec.type === "scatter")
      return {
        name: seriesName,
        type: "scatter",
        symbolSize: 10,
        data: matching.map((datum) => [Number(datum.x), datum.y]),
      };
    const readings = new Map(matching.map((datum) => [datum.x, datum.y]));
    const data = categories.map((category) => readings.get(category) ?? wireNull);
    const annotation = {
      data: spec.annotations.map((datum) => ({
        name: datum.label,
        coord: [datum.x, datum.y],
        value: datum.label,
      })),
    };
    if (spec.type === "line" || spec.type === "area") {
      const line: LineSeriesOption = {
        name: seriesName,
        type: "line",
        data,
        smooth: false,
        connectNulls: false,
        symbolSize: 7,
        lineStyle: { width: 3 },
        markPoint: annotation,
      };
      if (spec.type === "area") line.areaStyle = { opacity: 0.16 };
      return line;
    }
    const bar: BarSeriesOption = {
      name: seriesName,
      type: "bar",
      data,
      barMaxWidth: 52,
      itemStyle: { borderRadius: [4, 4, 0, 0] },
      markPoint: annotation,
    };
    if (spec.type === "stacked-bar") bar.stack = "total";
    return bar;
  });
  return {
    xAxis: {
      ...(spec.type === "scatter"
        ? { type: "value" as const }
        : { type: "category" as const, data: categories }),
      name: spec.xLabel ?? "",
      nameLocation: "middle",
      nameGap: 50,
      axisLabel: {
        color: spec.theme === "dark" ? "#ccc7bc" : "#514b42",
        rotate: categories.length > 12 ? 30 : 0,
        width: 110,
        overflow: "truncate",
      },
      nameTextStyle: { color: spec.theme === "dark" ? "#ccc7bc" : "#514b42" },
      axisLine: { lineStyle: { color: gridColor } },
      axisTick: { show: false },
    },
    yAxis: {
      type: "value",
      name: spec.yLabel ?? spec.y,
      nameGap: 20,
      splitLine: { lineStyle: { color: gridColor } },
      axisLabel: {
        color: spec.theme === "dark" ? "#ccc7bc" : "#514b42",
        formatter: spec.unit === "percentage" ? "{value}%" : "{value}",
      },
      nameTextStyle: { color: spec.theme === "dark" ? "#ccc7bc" : "#514b42" },
    },
    series,
  };
}

const label = z.union([z.string(), z.number()]).transform(String);
const cells = z.array(z.object({ x: label, y: label, value: z.number() }));

function heatmapOptions(
  rows: readonly ChartRow[],
  spec: ChartSpec,
): Result<EChartsOption, InvalidInput> {
  if (!spec.value) return invalidChart("A heatmap requires a value field");
  const valueField = spec.value;
  const parsed = cells.safeParse(
    rows.map((entry) => ({
      x: fieldValue(entry, spec.x),
      y: fieldValue(entry, spec.y),
      value: fieldValue(entry, valueField),
    })),
  );
  if (!parsed.success) return invalidChart("Heatmap cells require two labels and a numeric value");
  const data = parsed.data;
  const xs = [...new Set(data.map((datum) => datum.x))];
  const ys = [...new Set(data.map((datum) => datum.y))];
  if (xs.length > 50 || ys.length > 50 || data.length > 1000)
    return invalidChart("Heatmap exceeds 50 categories per axis or 1000 cells");
  if (new Set(data.map((datum) => JSON.stringify([datum.x, datum.y]))).size !== data.length)
    return invalidChart("Aggregate duplicate heatmap cells before rendering");
  return Result.ok<EChartsOption>({
    xAxis: {
      type: "category",
      data: xs,
      axisLabel: { color: spec.theme === "dark" ? "#ccc7bc" : "#514b42" },
    },
    yAxis: {
      type: "category",
      data: ys,
      axisLabel: { color: spec.theme === "dark" ? "#ccc7bc" : "#514b42" },
    },
    visualMap: {
      min: Math.min(...data.map((datum) => datum.value)),
      max: Math.max(...data.map((datum) => datum.value)),
      orient: "horizontal",
      bottom: 55,
      left: "center",
      inRange: { color: ["#303447", "#6b5c95", "#e7b65c"] },
      textStyle: { color: spec.theme === "dark" ? "#f6f1e7" : "#24211d" },
    },
    series: [
      {
        type: "heatmap",
        data: data.map((datum) => [xs.indexOf(datum.x), ys.indexOf(datum.y), datum.value]),
        label: { show: data.length < 80 },
      },
    ],
  });
}

function plotOptions(
  rows: readonly ChartRow[],
  spec: ChartSpec,
): Result<EChartsOption, InvalidInput> {
  if (rows.length === 0 || rows.length > 5000) return invalidChart("Charts require 1–5000 rows");
  if (spec.type === "heatmap") return heatmapOptions(rows, spec);
  const parsed = chartPoints(rows, spec);
  if (Result.isError(parsed)) return Result.err(parsed.error);
  const points = parsed.value;
  if (spec.type === "histogram")
    return histogram(points, spec).map((bins) => cartesianOptions(bins, spec));
  if (spec.type !== "donut") return Result.ok(cartesianOptions(points, spec));
  if (points.length > 12 || points.some((datum) => datum.y === wireNull || datum.y < 0))
    return invalidChart("Donut charts require at most 12 nonnegative, known observations");
  return Result.ok<EChartsOption>({
    legend: {
      top: "auto",
      bottom: 70,
      textStyle: { color: spec.theme === "dark" ? "#f6f1e7" : "#24211d" },
    },
    series: [
      {
        type: "pie",
        radius: ["37%", "61%"],
        center: ["50%", "54%"],
        label: { formatter: "{b}: {c}", color: spec.theme === "dark" ? "#f6f1e7" : "#24211d" },
        data: points.map((datum) => ({ name: String(datum.x), value: datum.y ?? 0 })),
      },
    ],
  });
}

function renderSvg(plot: EChartsOption, spec: ChartSpec) {
  const chart = init(undefined, undefined, {
    renderer: "svg",
    ssr: true,
    width: spec.width,
    height: spec.height,
  });
  try {
    chart.setOption({ ...commonOptions(spec), ...plot });
    return chart.renderToSVGString();
  } finally {
    chart.dispose();
  }
}

/** Validate the chart before loading fonts or allocating the renderer. */
export async function renderChart(
  rows: readonly ChartRow[],
  spec: ChartSpec,
): Promise<Result<{ svg: string; png: Buffer }, InvalidInput | Transient>> {
  const plot = plotOptions(rows, spec);
  if (Result.isError(plot)) return Result.err(plot.error);
  const font = await bundledFont();
  if (Result.isError(font)) return Result.err(font.error);
  return Result.try({
    try: () => {
      const svg = renderSvg(plot.value, spec);
      const rendered = new Resvg(svg, {
        font: { fontFiles: [font.value], loadSystemFonts: false, defaultFontFamily: "Inter" },
      });
      return { svg, png: rendered.render().asPng() };
    },
    catch: (cause) => new Transient({ operation: "render chart", detail: messageOf(cause) }),
  });
}
