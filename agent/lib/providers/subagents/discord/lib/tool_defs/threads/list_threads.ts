import type { REST } from "@discordjs/rest";
import { Result } from "better-result";
import { ChannelType, Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../../../shared/core/discord/index.ts";
import { UpstreamError } from "../../../../../../../../shared/core/errors.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { archivedThreadPages } from "../../archived-threads.ts";
import { guildChannel, summarizeThread, threadSchema, type ThreadResult } from "../../channels.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { channelId } from "../../constants.ts";

const activeThreadsSchema = z.object({ threads: z.array(threadSchema) });

/** Only these parent types expose the archived-thread routes. */
const PUBLIC_THREAD_PARENTS = new Set<number>([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);

/** Only text channels support the private and joined-private archives. */
async function archivedThreadsOf(
  rest: REST,
  parentChannelId: string,
  parentType: number,
): Promise<Result<ThreadResult[], UpstreamError>> {
  if (!PUBLIC_THREAD_PARENTS.has(parentType)) {
    return Result.err(
      new UpstreamError({
        service: "Discord",
        status: 400,
        detail: "channel type does not support archived threads",
      }),
    );
  }
  const publicThreads = await archivedThreadPages(
    rest,
    Routes.channelThreads(parentChannelId, "public"),
    "list public archived channel threads",
    "archive-timestamp",
  );
  if (Result.isError(publicThreads) || parentType !== ChannelType.GuildText) return publicThreads;
  const privateThreads = await archivedThreadPages(
    rest,
    Routes.channelThreads(parentChannelId, "private"),
    "list private archived channel threads",
    "archive-timestamp",
  );
  if (Result.isError(privateThreads)) return privateThreads;
  const joinedThreads = await archivedThreadPages(
    rest,
    Routes.channelJoinedArchivedThreads(parentChannelId),
    "list joined private archived channel threads",
    "thread-snowflake",
  );
  return joinedThreads.map((threads) => [
    ...publicThreads.value,
    ...privateThreads.value,
    ...threads,
  ]);
}

export const list_threads = defineTool({
  access: { risk: "read" },
  description:
    "List active threads in the server or archived threads in a specific channel. Use channel_id with include_archived to get archived threads from a particular channel.",
  input: z
    .strictObject({
      channel_id: channelId.optional(),
      include_archived: z.boolean().default(false),
    })
    .superRefine((value, ctx) => {
      if (value.include_archived && value.channel_id === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["channel_id"],
          message: "include_archived requires channel_id",
        });
      }
    }),
  execute: async (input) => {
    const rest = discordRest();
    const active = discordResponse(
      activeThreadsSchema,
      await rest.get(Routes.guildActiveThreads(DISCORD_GUILD_ID)),
      "list active guild threads",
    );
    if (Result.isError(active)) return Result.err(active.error);
    const foundThreads = new Map<string, ThreadResult>();
    for (const thread of active.value.threads) {
      if (input.channel_id === undefined || thread.parent_id === input.channel_id) {
        foundThreads.set(thread.id, thread);
      }
    }
    if (input.channel_id !== undefined) {
      const parent = await guildChannel(rest, input.channel_id);
      if (Result.isError(parent)) return Result.err(parent.error);
      if (input.include_archived) {
        const archived = await archivedThreadsOf(rest, input.channel_id, parent.value.type);
        if (Result.isError(archived)) return Result.err(archived.error);
        for (const thread of archived.value) foundThreads.set(thread.id, thread);
      }
    }
    return Result.ok([...foundThreads.values()].map(summarizeThread));
  },
});
