import { describe, expect, test } from "bun:test";
import { ok } from "node:assert/strict";

import { Result } from "better-result";
import { z } from "zod";

import { chartCsv, chartPoints, fieldValue } from "../../agent/lib/charts/data.ts";
import { renderChart } from "../../agent/lib/charts/render.ts";
import { chartInputSchema, chartSpecSchema } from "../../agent/lib/charts/spec.ts";
import type { ChartSpec } from "../../agent/lib/charts/spec.ts";

function success<T, E>(result: Result<T, E>) {
  ok(Result.isOk(result));
  return result.value;
}

const base = {
  title: "Chart verification",
  x: "date",
  y: "value",
  source: "Synthetic test fixture",
  alt: "Synthetic values for rendering verification.",
};
function spec(options: Partial<ChartSpec> = {}) {
  return chartSpecSchema.parse({ ...base, type: "bar", ...options });
}

describe("chart semantics", () => {
  test("exposes an acyclic tool input and validates nested JSON in chart rows", () => {
    expect(() => z.toJSONSchema(chartInputSchema, { io: "input", cycles: "throw" })).not.toThrow();
    const rows = [{ date: "A", metrics: [{ type: "reactions", value: 42 }] }];
    expect(chartInputSchema.parse({ spec: spec(), rows }).rows).toEqual(rows);
    expect(
      chartInputSchema.safeParse({ spec: spec(), rows: [{ metrics: [{ value: 42n }] }] }).success,
    ).toBe(false);
  });

  test("missing values stay unknown through aggregation", () => {
    const points = chartPoints(
      [{ date: "A", value: 5 }, { date: "A" }],
      spec({ aggregate: "sum" }),
    );
    expect(success(points)[0]?.y).toBeNull();
    const duplicate = chartPoints(
      [
        { date: "A", value: 1 },
        { date: "A", value: 2 },
      ],
      spec(),
    );
    ok(Result.isError(duplicate));
    expect(duplicate.error.message).toContain("explicit aggregation");
  });
  test("calendar days, local timestamps and week boundaries are distinct", () => {
    const points = chartPoints(
      [
        { date: "2026-11-16", value: 1 },
        { date: "2026-11-16T02:00:00Z", value: 2 },
      ],
      spec({ timeBucket: "week", aggregate: "sum" }),
    );
    expect(success(points).map((datum) => datum.x)).toEqual(["2026-11-16", "2026-11-09"]);
  });
  test("invalid timezones and impossible calendar days produce input errors", () => {
    const rows = [{ date: "2026-02-29", value: 3 }];
    expect(chartPoints(rows, spec({ timeBucket: "day" })).isErr()).toBe(true);
    const invalidZone = spec({ timeBucket: "day", timezone: "Invalid/Timezone" });
    const result = chartPoints([{ date: "2026-02-28", value: 3 }], invalidZone);
    ok(Result.isError(result));
    expect(result.error.subject).toBe("chart timezone");
  });

  test("mean and count include repeated categories, while scatter keeps each observation", () => {
    const rows = [
      { date: 1, value: 2 },
      { date: 1, value: 6 },
    ];
    expect(success(chartPoints(rows, spec({ aggregate: "mean" })))[0]?.y).toBe(4);
    expect(success(chartPoints(rows, spec({ aggregate: "count" })))[0]?.y).toBe(2);
    expect(success(chartPoints(rows, spec({ type: "scatter" })))).toHaveLength(2);
  });

  test("forbids sums of percentages and ambiguous data sources", () => {
    expect(
      chartInputSchema.safeParse({
        spec: spec({ unit: "percentage", aggregate: "sum" }),
        rows: [{ date: "A", value: 20 }],
      }).success,
    ).toBe(false);
    expect(
      chartInputSchema.safeParse({
        spec: spec(),
        rows: [{ date: "A", value: 20 }],
        datasetId: "a".repeat(32),
      }).success,
    ).toBe(false);
  });
  test("reads named provider metrics and protects CSV formulas", () => {
    expect(fieldValue({ metrics: [{ type: "reactions", value: 42 }] }, "metrics.reactions")).toBe(
      42,
    );
    expect(chartCsv([{ name: '=HYPERLINK("malicious")', count: 5 }])).toContain("'=");
  });
});

describe("chart rendering", () => {
  test("bad axis values and duplicate heatmap cells fail validation", async () => {
    const text = [{ date: "A", value: 1 }];
    expect((await renderChart(text, spec({ type: "scatter" }))).isErr()).toBe(true);
    expect((await renderChart(text, spec({ type: "histogram" }))).isErr()).toBe(true);
    expect((await renderChart([{ date: "A" }], spec({ type: "donut" }))).isErr()).toBe(true);
    const entry = { date: "A", value: "Morning", amount: 2 };
    const heatmap = spec({ type: "heatmap", value: "amount" });
    const duplicate = await renderChart([entry, entry], heatmap);
    ok(Result.isError(duplicate));
    expect(duplicate.error.message).toContain("duplicate heatmap");
  });

  test("histograms bin large source tables and retain their series", async () => {
    const rows = Array.from({ length: 2000 }, (_, index) => ({
      date: index % 100,
      value: 1,
      group: index % 2 ? "Group A" : "Group B",
    }));
    const output = success(await renderChart(rows, spec({ type: "histogram", series: "group" })));
    expect(output.svg).toContain("Group A");
    expect(output.svg).toContain("Group B");
  });
  test("narrow histogram bins remain distinct after label formatting", async () => {
    const rows = [{ date: 0 }, { date: 0.04 }];
    const output = success(await renderChart(rows, spec({ type: "histogram", bins: 2 })));
    expect(output.svg).toContain("0–0.02");
    expect(output.svg).toContain("0.02–0.04");
  });
  for (const type of [
    "line",
    "bar",
    "stacked-bar",
    "area",
    "scatter",
    "histogram",
    "heatmap",
    "donut",
  ] as const) {
    test(`${type} produces bounded SVG and PNG with bundled fonts`, async () => {
      const rows =
        type === "heatmap"
          ? [
              { date: "Monday", value: "AM", amount: 4 },
              { date: "Tuesday", value: "PM", amount: 7 },
            ]
          : [
              { date: 1, value: 4 },
              { date: 2, value: 7 },
            ];
      const rendered = success(
        await renderChart(
          rows,
          type === "heatmap" ? spec({ type, value: "amount" }) : spec({ type }),
        ),
      );
      expect(rendered.svg).toContain("<svg");
      expect(rendered.svg).toContain("Chart verification");
      expect(rendered.png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(rendered.png.length).toBeLessThan(8_000_000);
    });
  }
  test("light theme, long labels, sparse dates and multiple series render", async () => {
    const rows = [
      { date: "A sufficiently long label to wrap", value: 5, group: "One" },
      { date: "Another category", group: "Two" },
      { date: "Third category", value: 9, group: "Two" },
    ];
    const output = success(await renderChart(rows, spec({ theme: "light", series: "group" })));
    expect(output.svg).toContain("#faf8f2");
  });
});
