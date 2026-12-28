/** @fileoverview Chart rows can contain provider metrics, missing measurements and local calendar dates. */
import { InvalidInput } from "@repo/shared/errors";
import { wireNull } from "@repo/shared/json";
import { Result } from "better-result";
import { z } from "zod";

import type { ChartRow, ChartSpec } from "./spec.ts";

export interface ChartPoint {
  readonly x: string | number;
  readonly y: number | null;
  readonly series: string;
}

/** A path can name a metric in a provider array as well as a nested field. */
export function fieldValue(entry: ChartRow, path: string): z.JSONType | undefined {
  let value: z.JSONType | undefined = entry;
  for (const key of path.split(".")) {
    if (Array.isArray(value)) {
      const metric: ChartRow | undefined = value.find(
        (item): item is ChartRow =>
          z.util.isObject(item) &&
          !Array.isArray(item) &&
          item.type === key &&
          Object.hasOwn(item, "value"),
      );
      value = metric?.value;
    } else {
      value = z.util.isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
    }
  }
  return value;
}

/** Explain which data the caller can change before retrying the chart. */
export function invalidChart(issue: string) {
  return Result.err(new InvalidInput({ subject: "chart", issues: [issue] }));
}

const calendarDayPattern = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const isoDate = z.iso.date();

function bucketDate(
  value: string | number,
  bucket: ChartSpec["timeBucket"],
  formatter: Intl.DateTimeFormat | undefined,
): Result<string | number, InvalidInput> {
  if (!bucket || !formatter) return Result.ok(value);
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf()))
    return invalidChart("A time bucket requires valid timestamps");
  // Keep date-only inputs on their original day in every timezone.
  const calendarDay = calendarDayPattern.safeParse(value).data;
  if (calendarDay && !isoDate.safeParse(calendarDay).success) {
    return invalidChart("A time bucket requires valid calendar days");
  }
  const dateParts = formatter.formatToParts(date);
  const part = (name: string) => dateParts.find((entry) => entry.type === name)?.value ?? "";
  const day = calendarDay ?? `${part("year")}-${part("month")}-${part("day")}`;
  if (bucket === "month") return Result.ok(day.slice(0, 7));
  if (bucket === "day") return Result.ok(day);
  const local = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(local.valueOf()))
    return invalidChart("Date falls outside the supported range");
  local.setUTCDate(local.getUTCDate() - ((local.getUTCDay() + 6) % 7));
  return Result.ok(local.toISOString().slice(0, 10));
}

const xValue = z.union([z.string().max(200), z.number()]);
const yValue = z.number().nullable();
const seriesValue = z.union([z.string().max(100), z.number()]);

function readPoint(
  entry: ChartRow,
  spec: ChartSpec,
  formatter: Intl.DateTimeFormat | undefined,
): Result<ChartPoint, InvalidInput> {
  const x = xValue.safeParse(fieldValue(entry, spec.x));
  if (!x.success) return invalidChart(`Expected a label or number in ${spec.x}`);
  const bucket = bucketDate(x.data, spec.timeBucket, formatter);
  if (Result.isError(bucket)) return Result.err(bucket.error);
  if ((spec.type === "scatter" || spec.type === "histogram") && !Number.isFinite(bucket.value)) {
    return invalidChart(`${spec.type} requires a numeric x axis`);
  }
  const raw = spec.aggregate === "count" ? 1 : fieldValue(entry, spec.y);
  const y = yValue.safeParse(raw ?? wireNull);
  if (!y.success) return invalidChart(`Expected a number or a missing value in ${spec.y}`);
  let series = spec.yLabel ?? spec.y;
  if (spec.series) {
    const name = seriesValue.safeParse(fieldValue(entry, spec.series));
    if (!name.success) return invalidChart(`Expected a label or number in ${spec.series}`);
    series = String(name.data);
  }
  return Result.ok({ x: bucket.value, y: y.data, series });
}

function aggregate(
  values: readonly ChartPoint[],
  spec: ChartSpec,
): Result<ChartPoint[], InvalidInput> {
  const byCategory = new Map<string, { first: ChartPoint; count: number; total: number | null }>();
  for (const datum of values) {
    const key = JSON.stringify([datum.x, datum.series]);
    const group = byCategory.get(key);
    if (!group) {
      byCategory.set(key, { first: datum, count: 1, total: datum.y });
    } else {
      if (spec.aggregate === "none")
        return invalidChart("Duplicate x/series observations require an explicit aggregation");
      group.count++;
      group.total =
        group.total === wireNull || datum.y === wireNull ? wireNull : group.total + datum.y;
    }
  }
  const points: ChartPoint[] = [];
  for (const { first, count, total } of byCategory.values()) {
    if (total !== wireNull && !Number.isFinite(total))
      return invalidChart("Aggregate exceeds numeric limits");
    const y = spec.aggregate === "mean" && total !== wireNull ? total / count : total;
    points.push({ ...first, y });
  }
  return Result.ok(points);
}

/** Preserve gaps through aggregation so a chart never reports a missing measurement as zero. */
export function chartPoints(
  rows: readonly ChartRow[],
  spec: ChartSpec,
): Result<ChartPoint[], InvalidInput> {
  const formatter = spec.timeBucket
    ? Result.try({
        try: () =>
          new Intl.DateTimeFormat("en-CA", {
            timeZone: spec.timezone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }),
        catch: () => new InvalidInput({ subject: "chart timezone", issues: [spec.timezone] }),
      })
    : Result.ok(undefined);
  if (Result.isError(formatter)) return Result.err(formatter.error);

  const points: ChartPoint[] = [];
  for (const entry of rows) {
    const parsed = readPoint(entry, spec, formatter.value);
    if (Result.isError(parsed)) return Result.err(parsed.error);
    points.push(parsed.value);
  }
  const result =
    spec.type === "scatter" || spec.type === "histogram"
      ? Result.ok(points)
      : aggregate(points, spec);
  if (Result.isError(result)) return Result.err(result.error);
  const selected = result.value;
  if (new Set(selected.map((datum) => datum.series)).size > 12)
    return invalidChart("A chart supports at most 12 series");
  if (selected.length > 1000 && spec.type !== "histogram")
    return invalidChart("Aggregate the data to at most 1000 plotted points");
  if (spec.sort !== "input")
    selected.sort(
      (a, b) =>
        String(a.x).localeCompare(String(b.x), undefined, { numeric: true }) *
        (spec.sort === "descending" ? -1 : 1),
    );
  return Result.ok(selected);
}

/** Quote every cell and neutralize spreadsheet formulas in textual input. */
export function chartCsv(rows: readonly ChartRow[]): string {
  const keys = [...new Set(rows.flatMap((entry) => Object.keys(entry)))];
  const cell = (value: z.JSONType | undefined) => {
    if (value === undefined || value === wireNull) return '""';
    const string = z.string().safeParse(value);
    const text = string.success ? string.data : JSON.stringify(value);
    const safe = string.success && /^(?:[\t\r\n]|\s*[=+@-])/u.test(text) ? `'${text}` : text;
    return `"${safe.replaceAll('"', '""')}"`;
  };
  return [
    keys.map(cell).join(","),
    ...rows.map((entry) => keys.map((key) => cell(entry[key])).join(",")),
  ].join("\r\n");
}
