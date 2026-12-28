import { DISCORD_IDS } from "@repo/shared/discord";
import { messageOf, Transient } from "@repo/shared/errors";
import { Result } from "better-result";
import type { Client, GuildTextBasedChannel } from "discord.js";

/** Restrict Hack Night posts to the configured server text channel. */
export async function hackNightChannel(
  client: Client<true>,
): Promise<Result<GuildTextBasedChannel, Transient>> {
  const operation = "fetch hack night channel";
  const fetched = await Result.tryPromise({
    try: () => client.channels.fetch(DISCORD_IDS.channels.HACK_NIGHT),
    catch: (cause) => new Transient({ operation, detail: messageOf(cause) }),
  });
  if (Result.isError(fetched)) return Result.err(fetched.error);
  const channel = fetched.value;
  if (!channel?.isTextBased() || channel.isDMBased()) {
    return Result.err(new Transient({ operation, detail: "expected a guild text channel" }));
  }
  return Result.ok(channel);
}
