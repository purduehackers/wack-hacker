import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { guildThread, threadSchema } from "../../channels.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { discordSnowflakeSchema } from "../../constants.ts";

export const delete_thread = defineTool({
  access: { risk: "destructive" },
  description:
    "Delete a thread. This is irreversible and will permanently remove the thread and all its messages.",
  input: z.strictObject({ thread_id: discordSnowflakeSchema }),
  execute: async (input) => {
    const rest = discordRest();
    const target = await guildThread(rest, input.thread_id);
    if (Result.isError(target)) return Result.err(target.error);
    return discordResponse(
      threadSchema,
      await rest.delete(Routes.channel(input.thread_id)),
      "delete thread",
    ).map((thread) => ({ success: true, deleted: thread.name ?? input.thread_id }));
  },
});
