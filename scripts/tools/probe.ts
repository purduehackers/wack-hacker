/** @fileoverview Hold one local tool open until the test delivers a live correction. */
import { sessions } from "eve/server";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { updateKind } from "#lib/updates.ts";

import { wireNull } from "../../shared/wire.ts";

const probe = defineTool({
  description: "Wait for the synthetic correction.",
  inputSchema: z.strictObject({}),
  async execute(_, ctx) {
    const session = sessions.attach(ctx.session.id);
    const signal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(8000)]);
    for await (const event of session.stream({ signal })) {
      if (event.type === "data.emitted" && event.data.kind === updateKind) return "Finished.";
    }
    return "Timed out.";
  },
});
export default defineDynamic(({ turn }) =>
  turn?.metadata?.source === "100000000000000008" || turn?.metadata?.source === "100000000000000013"
    ? probe
    : wireNull,
);
