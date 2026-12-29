import { Result } from "better-result";
import { z } from "zod";

import { wireNull } from "../../../../shared/core/json.ts";
import { saveDataset } from "../lib/artifacts/datasets.ts";
import { defineDomainTool } from "../lib/policy/domain-tools.ts";
import { readBufferSnapshots } from "./snapshots.ts";

export const metric_snapshots = defineDomainTool({
  description:
    "Read Wack Hacker's stored daily Buffer observations. Use postId and metric for a chart-ready time series. Missing readings are null. Current cumulative post metrics are not daily accrued engagement or account follower totals. No snapshots means no observed history. Returns an authorized chart dataset when requested; rowsPath snapshots.*.posts.*.",
  access: { risk: "read", minRole: "organizer" },
  requires: ["BUFFER_ORGANIZATION_IDS"],
  input: z.strictObject({
    organizationId: z.string().min(1),
    from: z.iso.datetime(),
    to: z.iso.datetime(),
    series: z.strictObject({ postId: z.string().min(1), metric: z.string().min(1) }).optional(),
    limit: z.int().min(1).max(90).default(30),
    exportDataset: z.boolean().default(false),
  }),
  execute: async (input, ctx) => {
    const result = await readBufferSnapshots(
      input.organizationId,
      input.from,
      input.to,
      input.limit,
    );
    if (Result.isError(result)) return result;
    const selection = input.series;
    if (selection) {
      const metrics = z.array(z.object({ type: z.string(), value: z.number().nullable() }));
      return result.map(({ snapshots, complete }) => ({
        complete,
        ...selection,
        observations: snapshots.map((item) => item.status),
        rows: snapshots.map((item) => {
          const post = item.posts.find((entry) => entry.id === selection.postId);
          const observed = metrics
            .safeParse(post?.metrics)
            .data?.find((m) => m.type === selection.metric);
          return { x: item.observedAt.slice(0, 10), y: observed?.value ?? wireNull };
        }),
      }));
    }
    if (!input.exportDataset) return result;
    const snapshot = result.value;
    const dataset = await saveDataset(
      ctx,
      snapshot,
      "Buffer daily observations",
      snapshot.complete,
    );
    return dataset.map(({ id }) => ({ ...snapshot, datasetId: id }));
  },
});
