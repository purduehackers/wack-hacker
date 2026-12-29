import { Result } from "better-result";
import type { ToolContext } from "eve/tools";
import { json as jsonSchema, z } from "zod";

/** @fileoverview Save dataset snapshots and select rows for charts. */
import { InvalidInput, InvariantViolated } from "../../../../../shared/core/errors.ts";
import { jsonCodec } from "../../../../../shared/core/json.ts";
import { assertToolOutput } from "../serialization.ts";
import { artifactBytes, artifactForScope, artifactScope, saveArtifact } from "./store.ts";

export const datasetSchema = z.strictObject({
  source: z.string(),
  fetchedAt: z.iso.datetime(),
  complete: z.boolean(),
  data: jsonSchema(),
});
const datasetText = jsonCodec(datasetSchema);

/** Record the source and pagination status alongside the original tool data. */
export function saveDataset(ctx: ToolContext, data: unknown, source: string, complete: boolean) {
  return Result.gen(async function* () {
    const scope = yield* artifactScope(ctx);
    const value = {
      source,
      fetchedAt: new Date().toISOString(),
      complete,
      data: assertToolOutput(data),
    };
    const saved = yield* Result.await(
      saveArtifact(scope, {
        key: ctx.callId,
        kind: "dataset",
        filename: "dataset.json",
        mediaType: "application/json",
        body: Buffer.from(JSON.stringify(value)),
        metadata: { source, complete },
      }),
    );
    return Result.ok(saved);
  });
}

function pathError(issue: string) {
  return new InvalidInput({ subject: "dataset path", issues: [issue] });
}

/** A path like pages.*.data.edges.*.node flattens only explicit array wildcards. */
export function selectDatasetRows(
  value: z.JSONType,
  path: string,
): Result<z.JSONType[], InvalidInput> {
  let candidates = [value];
  for (const part of path.split(".").filter(Boolean)) {
    const next: z.JSONType[] = [];
    for (const entry of candidates) {
      if (part === "*") {
        if (!Array.isArray(entry))
          return Result.err(pathError("Dataset wildcard expected an array"));
        for (const item of entry) next.push(item);
        continue;
      }
      const child =
        !Array.isArray(entry) && z.util.isObject(entry) && Object.hasOwn(entry, part)
          ? entry[part]
          : undefined;
      if (child === undefined)
        return Result.err(pathError(`Dataset path does not contain ${part}`));
      next.push(child);
    }
    candidates = next;
  }
  return Result.ok(candidates.flatMap((entry) => (Array.isArray(entry) ? entry : [entry])));
}

/** Check the file type and stored schema before chart code consumes a snapshot. */
export function readDataset(ctx: ToolContext, id: string) {
  return Result.gen(async function* () {
    const scope = yield* artifactScope(ctx);
    const artifact = yield* Result.await(artifactForScope(id, scope));
    if (artifact.kind !== "dataset")
      return Result.err(
        new InvalidInput({ subject: "dataset", issues: ["Expected a dataset artifact"] }),
      );
    const contents = yield* Result.await(artifactBytes(artifact));
    const dataset = datasetText.safeParse(contents.toString());
    if (!dataset.success)
      return Result.err(
        new InvariantViolated({
          invariant: "Stored dataset matches the dataset schema",
          detail: artifact.id,
        }),
      );
    return Result.ok(dataset.data);
  });
}
