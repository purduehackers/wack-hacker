/** @fileoverview Check current Discord membership and channel visibility directly with Discord. */

import { setTimeout } from "node:timers/promises";

import { Result } from "better-result";
import { z } from "zod";

import { discordId } from "./ids.ts";

export const guildId = "772576325897945119";
export const organizerRole = "1012751663322382438";
export const projectServices = "809628659253248000";

export type DiscordReader = (path: string) => Promise<unknown>;

/** Authorization headers must never follow a redirect or reach a caller-selected origin. */
export async function discordRead(path: string, unavailable?: () => void): Promise<unknown> {
  const token = process.env.DISCORD_BOT_TOKEN?.trim();
  if (
    !token ||
    !/^\/(?:users\/@me|guilds\/\d+\/(?:roles|members\/\d+)|channels\/\d+(?:\/messages\/\d+)?)$/u.test(
      path,
    )
  )
    return {};
  const result = await Result.tryPromise(async (): Promise<unknown> => {
    const signal = AbortSignal.timeout(7500);
    const url = "https://discord.com/api/v10" + path;
    const options = {
      headers: { authorization: "Bot " + token },
      signal,
      redirect: "error",
      cache: "no-store",
    } as const;
    let response = await fetch(url, options);
    for (let attempt = 0; response.status === 429 && attempt < 3; attempt++) {
      const seconds = Number(
        response.headers.get("X-RateLimit-Reset-After") ?? response.headers.get("Retry-After"),
      );
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 6) break;
      await response.body?.cancel();
      await setTimeout(Math.ceil(seconds * 1000) + 50, undefined, { signal });
      response = await fetch(url, options);
    }
    if (response.status === 429 || response.status >= 500 || response.status === 408) {
      unavailable?.();
      console.warn("Discord permission read deferred", response.status);
    }
    if (!response.ok) return {};
    return response.json();
  });
  if (Result.isOk(result)) return result.value;
  unavailable?.();
  return {};
}

const bits = z
  .string()
  .regex(/^\d{1,40}$/u)
  .transform(BigInt);
const overwrite = z.object({ id: discordId, type: z.literal([0, 1]), allow: bits, deny: bits });
export const roles = z.array(
  z.object({
    id: discordId,
    permissions: bits,
    tags: z.object({ bot_id: discordId.optional() }).optional(),
  }),
);
const member = z.object({
  user: z.object({ id: discordId, bot: z.boolean().optional() }),
  roles: z.array(discordId),
  pending: z.boolean().optional(),
});
export const parentChannel = z.object({
  id: discordId,
  guild_id: z.literal(guildId),
  type: z.literal(0),
  nsfw: z.boolean().optional(),
  permission_overwrites: z.array(overwrite),
});
const publicParent = parentChannel.extend({ type: z.literal([0, 15]) });
const publicThread = z.object({
  id: discordId,
  guild_id: z.literal(guildId),
  type: z.literal(11),
  parent_id: discordId,
});
export const botIdentity = z.object({ id: discordId, bot: z.literal(true) });
type Overwrites = z.output<typeof overwrite>[];
const view = 1n << 10n;
const administrator = 1n << 3n;

/** Discord applies @everyone, then combined role overrides, then individual overrides. */
function canView(
  user: z.output<typeof member>,
  guildRoles: z.output<typeof roles>,
  entries: Overwrites,
  required: bigint,
) {
  const assigned = new Set([guildId, ...user.roles]);
  const active = guildRoles.filter((role) => assigned.has(role.id));
  if (active.length !== assigned.size) return false;
  const base = active.reduce((permissions, role) => permissions | role.permissions, 0n);
  if (base & administrator) return true;
  const apply = (permissions: bigint, relevant: Overwrites) => {
    const deny = relevant.reduce((mask, entry) => mask | entry.deny, 0n);
    const allow = relevant.reduce((mask, entry) => mask | entry.allow, 0n);
    return (permissions & ~deny) | allow;
  };
  const everyone = apply(
    base,
    entries.filter((entry) => entry.type === 0 && entry.id === guildId),
  );
  const granted = apply(
    everyone,
    entries.filter((entry) => entry.type === 0 && entry.id !== guildId && assigned.has(entry.id)),
  );
  const individual = entries.filter((entry) => entry.type === 1 && entry.id === user.user.id);
  return (apply(granted, individual) & required) === required;
}

/** Starship Bots shares the Wack project room. That role cannot grant organizer authority. */
export function organizerAudience(
  entries: Overwrites,
  guildRoles: z.output<typeof roles>,
  bot: string,
  parentId?: string,
  approvedProjectBot?: string,
) {
  const botRoles = guildRoles.filter((role) => role.tags?.bot_id === bot);
  const approved =
    parentId === "1463772489380401310" &&
    bot === approvedProjectBot &&
    guildRoles.some((role) => role.id === projectServices);
  return (
    entries.some((entry) => entry.type === 0 && entry.id === guildId && !!(entry.deny & view)) &&
    entries.every(
      (entry) =>
        !(entry.allow & view) ||
        (entry.type === 1
          ? entry.id === bot
          : entry.id === organizerRole ||
            (approved && entry.id === projectServices) ||
            botRoles.some((role) => role.id === entry.id)),
    )
  );
}

interface Membership {
  owner: string;
  parent: string;
  thread: string;
  organizer: boolean;
  history?: boolean;
  review?: boolean;
}

function destinationMatches(
  parent: z.output<typeof publicParent>,
  threadId: string,
  destination: unknown,
) {
  if (threadId === parent.id) return parent.type === 0;
  const thread = publicThread.safeParse(destination).data;
  return thread?.id === threadId && thread.parent_id === parent.id;
}

async function currentAccess(
  { owner, parent: channelId, thread: threadId, organizer, history, review }: Membership,
  read: DiscordReader,
  approvedProjectBot?: string,
) {
  if (![owner, channelId, threadId].every((id) => discordId.safeParse(id).success)) return false;
  const clientId = discordId.safeParse(process.env.DISCORD_BOT_CLIENT_ID).data;
  if (!clientId) return false;
  const [identity, membership, allRoles, room, destination, botMember] = await Promise.all([
    read("/users/@me"),
    read("/guilds/" + guildId + "/members/" + owner),
    read("/guilds/" + guildId + "/roles"),
    read("/channels/" + channelId),
    threadId === channelId ? undefined : read("/channels/" + threadId),
    history ? read("/guilds/" + guildId + "/members/" + clientId) : undefined,
  ]);
  const self = botIdentity.safeParse(identity).data;
  const user = member.safeParse(membership).data;
  const guildRoles = roles.safeParse(allRoles).data;
  const parent = (organizer ? parentChannel : publicParent).safeParse(room).data;
  if (
    self?.id !== clientId ||
    !user ||
    user.user.bot ||
    user.pending ||
    user.user.id !== owner ||
    !guildRoles ||
    parent?.id !== channelId
  )
    return false;
  if (!destinationMatches(parent, threadId, destination)) return false;
  const required = history ? view | (1n << 16n) : view;
  if (history) {
    const bot = member.safeParse(botMember).data;
    if (
      bot?.user.id !== clientId ||
      !bot.user.bot ||
      !canView(bot, guildRoles, parent.permission_overwrites, required)
    )
      return false;
  }
  if (!canView(user, guildRoles, parent.permission_overwrites, required)) return false;
  if (!organizer) return !review || user.roles.includes(organizerRole);
  return (
    user.roles.includes(organizerRole) &&
    organizerAudience(
      parent.permission_overwrites,
      guildRoles,
      self.id,
      channelId,
      approvedProjectBot,
    )
  );
}

/** Failed or malformed Discord reads never prove current access. */
export async function recheckMember(
  subject: Membership,
  read: DiscordReader = discordRead,
  approvedProjectBot?: string,
): Promise<boolean> {
  const result = await Result.tryPromise(() => currentAccess(subject, read, approvedProjectBot));
  return Result.isOk(result) && result.value;
}

/** Share a permission snapshot only within one operation. Delivery always creates a fresh one. */
export function discordSnapshot(read: DiscordReader): DiscordReader {
  const responses = new Map<string, Promise<unknown>>();
  return (path) => {
    const prior = responses.get(path) ?? read(path);
    responses.set(path, prior);
    return prior;
  };
}

/** Classify the minimum readership proven by Discord, including the parent of a public thread. */
export async function historyAudience(channel: string, owner: string, read: DiscordReader) {
  const raw = await read("/channels/" + channel);
  const thread = publicThread.safeParse(raw).data;
  const parent = thread ? await read("/channels/" + thread.parent_id) : raw;
  const room = publicParent.safeParse(parent).data;
  if (!room || room.nsfw || (thread?.id ?? room.id) !== channel) return "restricted" as const;
  const entries = room.permission_overwrites;
  const guildRoles = roles.safeParse(await read("/guilds/" + guildId + "/roles")).data;
  const required = view | (1n << 16n);
  if (!guildRoles || entries.some((entry) => entry.id !== guildId && !!(entry.deny & required)))
    return "restricted" as const;
  const visible = (assigned: string[]) =>
    canView(
      { user: { id: owner }, roles: assigned },
      guildRoles,
      entries.filter((entry) => entry.type === 0),
      required,
    );
  const everyone = visible([]);
  if (!everyone && !visible([organizerRole])) return "restricted" as const;
  const allowed = await recheckMember(
    {
      owner,
      parent: room.id,
      thread: channel,
      organizer: false,
      history: true,
      review: !everyone,
    },
    read,
  );
  if (!allowed) return "restricted" as const;
  return everyone ? ("public" as const) : ("organizers" as const);
}
