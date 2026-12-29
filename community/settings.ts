/** @fileoverview The community process reads only its channel grants and connection settings. */

import { z } from "zod";

import { includesChannel } from "../shared/discord-ids.ts";
import { channelIds, discordId } from "../shared/discord-ids.ts";
import { recheckMember, type DiscordReader } from "../shared/discord-members.ts";
import { features, json, modes } from "./features.ts";

export { channelIds, discordId };

const permission = z.enum([
  "public.read",
  "public.create",
  "organization.read",
  "organization.draft",
  "organization.write",
]);
type Permission = z.output<typeof permission>;
const grants = json.pipe(z.record(discordId, z.array(permission)));

export const settings = z
  .object({
    DISCORD_BOT_CLIENT_ID: discordId,
    DISCORD_BOT_TOKEN: z.string().trim().min(1),
    REDIS_URL: z.url({ protocol: /^rediss?$/u }),
    COMMUNITY_CHANNEL_IDS: channelIds.optional(),
    COMMUNITY_ORGANIZER_CHANNEL_IDS: channelIds.optional(),
    DISCORD_CHANNEL_IDS: channelIds.default(["*"]),
    ORGANIZER_CHANNEL_IDS: channelIds.default([]),
    COMMUNITY_CHANNEL_MODES: features.optional(),
    COMMUNITY_PERMISSIONS: grants.optional(),
  })
  .transform(({ COMMUNITY_CHANNEL_IDS, COMMUNITY_ORGANIZER_CHANNEL_IDS, ...config }) => {
    const channels = COMMUNITY_CHANNEL_IDS ?? config.DISCORD_CHANNEL_IDS;
    return {
      ...config,
      DISCORD_CHANNEL_IDS: channels,
      ORGANIZER_CHANNEL_IDS:
        COMMUNITY_ORGANIZER_CHANNEL_IDS ??
        config.ORGANIZER_CHANNEL_IDS.filter((id) => includesChannel(channels, id)),
    };
  })
  .refine((value) => value.DISCORD_CHANNEL_IDS.length > 0, "Allow at least one community channel.")
  .refine(
    (value) =>
      [
        ...value.ORGANIZER_CHANNEL_IDS,
        ...Object.keys(value.COMMUNITY_CHANNEL_MODES ?? {}),
        ...Object.keys(value.COMMUNITY_PERMISSIONS ?? {}),
      ].every((id) => includesChannel(value.DISCORD_CHANNEL_IDS, id)),
    "Configure only allowed community channels.",
  )
  .refine(
    (value) =>
      Object.entries(value.COMMUNITY_PERMISSIONS ?? {}).every(
        ([id, list]) =>
          value.ORGANIZER_CHANNEL_IDS.includes(id) ||
          list.every((name) => name.startsWith("public.")),
      ),
    "Organizer permissions require a private organizer channel.",
  );

export type Settings = z.output<typeof settings>;
type Rooms = Pick<
  Settings,
  "DISCORD_CHANNEL_IDS" | "ORGANIZER_CHANNEL_IDS" | "COMMUNITY_PERMISSIONS"
>;

/** A private room must also appear on the general allowlist. */
export function organizerDestination(parent: string, config: Rooms) {
  return (
    includesChannel(config.DISCORD_CHANNEL_IDS, parent) &&
    config.ORGANIZER_CHANNEL_IDS.includes(parent)
  );
}

/** Organizer access alone never grants permission to write. */
export function channelPolicy(parent: string, config: Rooms) {
  const defaults: Permission[] = [];
  if (!includesChannel(config.DISCORD_CHANNEL_IDS, parent)) return { capabilities: defaults };
  defaults.push("public.read", "public.create");
  if (organizerDestination(parent, config)) defaults.push("organization.read");
  return { capabilities: config.COMMUNITY_PERMISSIONS?.[parent] ?? defaults };
}

/** An in-flight interaction can lose its private audience, role or local grant. */
export async function recheckOrganizer(
  config: Settings,
  member: { owner: string; thread: string; parent: string },
  required: "organization.read" | "organization.draft" | "organization.write",
  read?: DiscordReader,
) {
  const { parent } = member;
  const allowed = (current: Settings) =>
    current.DISCORD_BOT_CLIENT_ID === config.DISCORD_BOT_CLIENT_ID &&
    organizerDestination(parent, current) &&
    channelPolicy(parent, current).capabilities.includes(required) &&
    modes(current.COMMUNITY_CHANNEL_MODES, parent).commands === "live";
  function current() {
    const active = settings.safeParse(process.env).data;
    return !!active && allowed(active) && allowed(config);
  }
  return (
    current() &&
    (await recheckMember({ ...member, organizer: true }, read, config.DISCORD_BOT_CLIENT_ID)) &&
    current()
  );
}
