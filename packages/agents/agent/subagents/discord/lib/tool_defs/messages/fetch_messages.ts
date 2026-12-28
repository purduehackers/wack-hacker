import { makeURLSearchParams } from "@discordjs/rest";
import { Result } from "better-result";
import { Routes, type RESTGetAPIChannelMessagesQuery } from "discord-api-types/v10";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { guildChannel } from "../../channels.ts";
import { discordResponse, discordRest } from "../../client.ts";
import { channelId, discordSnowflakeSchema } from "../../constants.ts";
import { messageSchema, summarizeMessage } from "../../messages.ts";

export const fetch_messages = defineTool({
  access: { risk: "read" },
  description:
    "Fetch recent messages from a channel. Returns messages sorted oldest-first with author info, content, timestamps, attachments, and pin status. Supports pagination via before/after message IDs.",
  input: z.strictObject({
    channel_id: channelId,
    limit: z.int().min(1).max(100).default(25),
    before: discordSnowflakeSchema.optional(),
    after: discordSnowflakeSchema.optional(),
  }),
  execute: async (input) => {
    const rest = discordRest();
    const channel = await guildChannel(rest, input.channel_id);
    if (Result.isError(channel)) return channel;
    const query: RESTGetAPIChannelMessagesQuery = { limit: input.limit };
    if (input.before !== undefined) query.before = input.before;
    if (input.after !== undefined) query.after = input.after;
    return discordResponse(
      z.array(messageSchema),
      await rest.get(Routes.channelMessages(input.channel_id), {
        query: makeURLSearchParams(query),
      }),
      "fetch channel messages",
    ).map((fetchedMessages) =>
      fetchedMessages
        .toSorted((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp))
        .map(summarizeMessage),
    );
  },
});
