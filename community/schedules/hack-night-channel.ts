import { Result } from "better-result";
import { ChannelType, type Client, type TextChannel } from "discord.js";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { messageOf, Transient } from "../../shared/core/errors.ts";
import type { HackNightSettings } from "../hack.ts";
import { HACK_NIGHT_THREAD_PREFIX } from "../integrations/image-drop.ts";
import { calendarDate } from "../utils/dates.ts";

/** The date identifies the same Friday on the invitation and during cleanup. */
export function photoThreadName(date: Date): string {
  const { month, day } = calendarDate(date);
  return `${HACK_NIGHT_THREAD_PREFIX} - ${String(month).padStart(2, "0")}/${String(day).padStart(2, "0")}`;
}

/** A valid destination and the same scheduled occurrence must both survive a delay. */
export function scheduledRoom(settings: HackNightSettings, renew: HackNightSettings["renew"]) {
  return { ...settings, renew: async () => (await settings.renew()) && renew() };
}

/** The pilot can see the main channel. Only the configured destination may receive posts. */
export async function hackNightChannel(
  client: Client<true>,
  settings: HackNightSettings,
): Promise<Result<TextChannel, Transient>> {
  const operation = "fetch hack night channel";
  const fetched = await Result.tryPromise({
    try: () => client.channels.fetch(settings.channelId, { force: true }),
    catch: (cause) => new Transient({ operation, detail: messageOf(cause) }),
  });
  if (Result.isError(fetched)) return Result.err(fetched.error);
  const channel = fetched.value;
  if (
    channel?.type !== ChannelType.GuildText ||
    channel.id !== settings.channelId ||
    channel.guildId !== DISCORD_GUILD_ID
  ) {
    return Result.err(new Transient({ operation, detail: "unexpected Discord destination" }));
  }
  return Result.ok(channel);
}

/** Network calls or a countdown delay can outlast the lease that admitted the schedule. */
export async function hackNightWrite<T>(
  settings: HackNightSettings,
  operation: string,
  write: () => Promise<T>,
): Promise<Result<T, Transient>> {
  if (!(await settings.renew()))
    return Result.err(new Transient({ operation, detail: "Gateway lost its writer lease." }));
  return Result.tryPromise({
    try: write,
    catch: (cause) => new Transient({ operation, detail: messageOf(cause) }),
  });
}
