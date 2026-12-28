/** @fileoverview A chart revision reuses the source rows and replaces the plotting instructions. */
import { InvalidInput, InvariantViolated } from "@repo/shared/errors";
import { jsonCodec } from "@repo/shared/json";
import { Result } from "better-result";
import type { ToolContext } from "eve/tools";
import { json, z } from "zod";

import { readDataset, selectDatasetRows } from "../artifacts/datasets.ts";
import {
  artifactBytes,
  artifactForScope,
  artifactScope,
  attachArtifacts,
  saveArtifact,
  type ArtifactScope,
} from "../artifacts/store.ts";
import { chartCsv } from "./data.ts";
import { renderChart } from "./render.ts";
import { type chartInputSchema, chartSpecSchema } from "./spec.ts";

const rowsSchema = z.array(z.record(z.string(), json())).min(1).max(5000);
const savedChart = jsonCodec(z.strictObject({ spec: chartSpecSchema, rows: rowsSchema }));

function rowsForChart(
  input: z.output<typeof chartInputSchema>,
  ctx: ToolContext,
  scope: ArtifactScope,
) {
  return Result.gen(async function* () {
    if (input.rows) return Result.ok(input.rows);
    if (input.datasetId) {
      const dataset = yield* Result.await(readDataset(ctx, input.datasetId));
      if (!dataset.complete)
        return Result.err(
          new InvalidInput({
            subject: "chart dataset",
            issues: ["Finish pagination or explicitly supply and label a partial table"],
          }),
        );
      const selected = yield* selectDatasetRows(dataset.data, input.rowsPath);
      const rows = rowsSchema.safeParse(selected);
      if (!rows.success)
        return Result.err(
          new InvalidInput({
            subject: "chart rows",
            issues: ["Select 1–5000 objects with rowsPath"],
          }),
        );
      return Result.ok(rows.data);
    }
    const saved = yield* Result.await(artifactForScope(input.previousChartId ?? "", scope));
    if (saved.kind !== "chart-spec")
      return Result.err(
        new InvalidInput({
          subject: "previousChartId",
          issues: ["Expected a saved chart specification"],
        }),
      );
    const body = yield* Result.await(artifactBytes(saved));
    const chart = savedChart.safeParse(body.toString());
    if (!chart.success)
      return Result.err(
        new InvariantViolated({
          invariant: "Stored chart matches the chart schema",
          detail: saved.id,
        }),
      );
    return Result.ok(chart.data.rows);
  });
}

/** Make the PNG, SVG and CSV visible together after every file reaches storage. */
export function createChart(input: z.output<typeof chartInputSchema>, ctx: ToolContext) {
  return Result.gen(async function* () {
    const scope = yield* artifactScope(ctx);
    const rows = yield* Result.await(rowsForChart(input, ctx, scope));
    const rendered = yield* Result.await(renderChart(rows, input.spec));
    const metadata = { title: input.spec.title, alt: input.spec.alt, source: input.spec.source };
    const base = { key: ctx.callId, metadata, retained: input.retained };
    const saved = yield* Result.await(
      saveArtifact(scope, {
        ...base,
        kind: "chart-spec",
        filename: "chart.json",
        mediaType: "application/json",
        body: Buffer.from(JSON.stringify({ spec: input.spec, rows })),
      }),
    );
    const files = [
      { filename: "chart.png", mediaType: "image/png", body: rendered.png },
      { filename: "chart.svg", mediaType: "image/svg+xml", body: Buffer.from(rendered.svg) },
      { filename: "data.csv", mediaType: "text/csv", body: Buffer.from(chartCsv(rows)) },
    ];
    const artifacts = [];
    for (const exportFile of files) {
      const stored = yield* Result.await(
        saveArtifact(scope, { ...base, ...exportFile, kind: "chart" }),
      );
      artifacts.push({
        id: stored.id,
        filename: stored.filename,
        mediaType: stored.mediaType,
        bytes: stored.bytes,
      });
    }
    yield* Result.await(
      attachArtifacts(
        artifacts.map((item) => item.id),
        scope,
      ),
    );
    return Result.ok({
      chartId: saved.id,
      artifacts,
      alt: input.spec.alt,
      rows: rows.length,
      delivery: "Attached to the final Discord reply",
    });
  });
}
