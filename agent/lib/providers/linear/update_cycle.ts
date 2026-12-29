import { z } from "zod";

import { defineDomainTool as defineTool } from "../lib/policy/domain-tools.ts";
import { linear } from "./client.ts";

export const update_cycle = defineTool({
  description: "Change Linear cycle dates. Use UpdateCycle for name or description.",
  access: { risk: "write" },
  input: z
    .strictObject({
      id: z.string().describe("Cycle UUID"),
      starts_at: z.iso.datetime({ offset: true }).exactOptional().describe("ISO 8601 start"),
      ends_at: z.iso.datetime({ offset: true }).exactOptional().describe("ISO 8601 end"),
    })
    .refine((value) => !!value.starts_at || !!value.ends_at),
  execute: async ({ id, starts_at, ends_at }) => {
    const patch: Parameters<typeof linear.updateCycle>[1] = {};
    if (starts_at !== undefined) patch.startsAt = new Date(starts_at);
    if (ends_at !== undefined) patch.endsAt = new Date(ends_at);
    const payload = await linear.updateCycle(id, patch);
    const cycle = await payload.cycle;
    if (!cycle) return JSON.stringify({ error: "Failed to update cycle" });
    return JSON.stringify({ id: cycle.id, number: cycle.number, name: cycle.name });
  },
});
