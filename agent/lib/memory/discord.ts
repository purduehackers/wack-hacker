/** @fileoverview Revalidate the source at recall and delivery, including edits made while Wack was offline. */
import { Result } from "better-result";
import type { Client } from "discord.js";
import { z } from "zod";

import {
  botIdentity,
  discordAuth,
  discordRead,
  type DiscordReader,
  guildId,
  organizerAudience,
  organizerRole,
  parentChannel,
  recheckCapability,
  roles,
} from "../../../shared/access.ts";
import { includesChannel } from "../../../shared/discord-ids.ts";
import type { SourceCheck } from "../../../shared/memory.ts";
import { channelIds, discordId, channelPolicy } from "../../../shared/policy.ts";
import type { Subject } from "../../../shared/wire.ts";
import { audience, parentProject } from "./store.ts";

/** An organizer role alone cannot widen a room with extra readers or individual denials. */
async function sameOrganizers(subject: Subject, parent: string, read: DiscordReader) {
  const source = { ...subject, parent, thread: parent };
  if (
    !subject.organizer ||
    ![subject, source].every((room) => {
      const scope = audience(room);
      return scope !== "off" && scope.kind === "organizers";
    })
  )
    return false;
  if (!(await recheckCapability(discordAuth(source), "memory.propose", read))) return false;
  return equivalent(subject.parent, parent, read);
}

async function equivalent(destination: string, parent: string, read: DiscordReader) {
  if (parent === destination) return true;
  const [from, to] = await Promise.all(
    [parent, destination].map(
      async (id) => parentChannel.safeParse(await read("/channels/" + id)).data,
    ),
  );
  if (!from || !to || from.id !== parent || to.id !== destination) return false;
  const flags = (1n << 10n) | (1n << 16n);
  const viewers = (entries: typeof from.permission_overwrites) =>
    entries
      .filter((e) => e.id !== process.env.DISCORD_BOT_CLIENT_ID && (e.allow | e.deny) & flags)
      .map((e) => [e.type, e.id, e.allow & flags, e.deny & flags].join("/"))
      .sort()
      .join(",");
  return (
    from.permission_overwrites.some((e) => e.id === organizerRole && !!(e.allow & 1024n)) &&
    viewers(from.permission_overwrites) === viewers(to.permission_overwrites)
  );
}

// Only original messages and replies can supply evidence. A forward has a different author.
const message = z.object({
  id: discordId,
  channel_id: discordId,
  guild_id: z.literal(guildId).optional(),
  author: z.object({ id: discordId, bot: z.literal(false).optional() }),
  type: z.literal([0, 19]),
  webhook_id: z.never().optional(),
  message_reference: z.object({ type: z.literal(0).optional() }).optional(),
  edited_timestamp: z.null(),
  content: z.string().trim().min(1),
});

/** Share only the current access check. A new delivery must refresh roles and both audiences. */
function checked(subject: Subject, read: DiscordReader, fetchMessage: SourceCheck): SourceCheck {
  let permission: Promise<boolean> | undefined;
  const parents = new Map<string, Promise<boolean>>();
  return async (ref) => {
    if (
      ((!ref.parent || ref.parent === subject.parent) &&
        ref.channel !== subject.parent &&
        ref.channel !== subject.thread &&
        !parentProject(subject.parent)) ||
      !discordId.safeParse(ref.channel).success ||
      !discordId.safeParse(ref.source).success ||
      !discordId.safeParse(ref.owner).success
    )
      return false;
    permission ??= recheckCapability(discordAuth(subject), "memory.propose", read);
    if (!(await permission)) return false;
    if (ref.parent && ref.parent !== subject.parent) {
      if (ref.channel !== ref.parent) return false;
      const check = parents.get(ref.parent) ?? sameOrganizers(subject, ref.parent, read);
      parents.set(ref.parent, check);
      return (await check) && originalMessage(ref, read);
    }
    if (
      ref.channel !== subject.parent &&
      ref.channel !== subject.thread &&
      !(await publicSibling(subject.parent, ref.channel, read))
    )
      return false;
    return fetchMessage({ channel: ref.channel, owner: ref.owner, source: ref.source });
  };
}

const publicThread = z.object({
  id: discordId,
  type: z.literal(11),
  guild_id: z.literal(guildId),
  parent_id: discordId,
});

async function publicSibling(parent: string, channel: string, read: DiscordReader) {
  const result = await Result.tryPromise(() => read("/channels/" + channel));
  if (Result.isError(result)) return false;
  const source = publicThread.safeParse(result.value).data;
  return source?.parent_id === parent && source.id === channel;
}

/** Verify the destination class independently of any individual caller's authority. */
export async function audienceCheck(parent: string, read: DiscordReader = discordRead) {
  const restricted = channelIds.safeParse(process.env.ORGANIZER_CHANNEL_IDS ?? "").data;
  const allowed =
    process.env.DISCORD_CHANNEL_IDS === undefined
      ? [parent]
      : channelIds.safeParse(process.env.DISCORD_CHANNEL_IDS).data;
  const expected = discordId.safeParse(process.env.DISCORD_BOT_CLIENT_ID).data;
  if (!expected || !restricted || !allowed || !includesChannel(allowed, parent)) return false;
  const [identity, room, permissions] = await Promise.all([
    read("/users/@me"),
    read("/channels/" + parent),
    read("/guilds/" + guildId + "/roles"),
  ]);
  const source = parentChannel.safeParse(room).data;
  const guildRoles = roles.safeParse(permissions).data;
  if (botIdentity.safeParse(identity).data?.id !== expected || source?.id !== parent || !guildRoles)
    return false;
  const entries = source.permission_overwrites;
  if (restricted.includes(parent)) return organizerAudience(entries, guildRoles, expected, parent);
  const everyone = guildRoles.find((entry) => entry.id === guildId);
  if (!everyone) return false;
  const overwrite = entries.find((entry) => entry.id === guildId && entry.type === 0);
  const flags = (everyone.permissions & ~(overwrite?.deny ?? 0n)) | (overwrite?.allow ?? 0n);
  const required = (1n << 10n) | (1n << 16n);
  return (flags & required) === required;
}

/** A routine has no human principal. Check the source audience afresh for each pass. */
export function scheduledSourceCheck(
  read: DiscordReader = discordRead,
  anchor?: string,
): SourceCheck {
  const permissions = new Map<string, Promise<boolean>>();
  return async (ref) => {
    const parent = discordId.safeParse(ref.parent).data;
    if (!parent) return false;
    const check =
      permissions.get(parent) ??
      (async () => {
        if (!(await audienceCheck(parent, read))) return false;
        return (
          !anchor ||
          parent === anchor ||
          (channelPolicy(parent).environment === "organizer" &&
            (await equivalent(anchor, parent, read)))
        );
      })();
    permissions.set(parent, check);
    const result = await Result.tryPromise(() => check);
    return Result.isOk(result) && result.value && originalMessage(ref, read);
  };
}

function matches(ref: Parameters<SourceCheck>[0], input: unknown) {
  const item = message.safeParse(input).data;
  return item?.id === ref.source && item.channel_id === ref.channel && item.author.id === ref.owner;
}

/** Scheduled consolidation can verify an exact message with the bot's own access and no assumed member role. */
export async function originalMessage(ref: Parameters<SourceCheck>[0], read = discordRead) {
  if (
    ref.parent &&
    ref.channel !== ref.parent &&
    !(await publicSibling(ref.parent, ref.channel, read))
  )
    return false;
  const fetched = await Result.tryPromise(() =>
    read("/channels/" + ref.channel + "/messages/" + ref.source),
  );
  return Result.isOk(fetched) && matches(ref, fetched.value);
}

/** Eve has no gateway client and must apply the same message checks to a fresh REST response. */
export function restSourceCheck(subject: Subject, read = discordRead): SourceCheck {
  return checked(subject, read, (ref) => originalMessage(ref, read));
}

function visibleRooms(client: Client<true>, subject: Subject) {
  return Result.tryPromise(async () => {
    const bot = client.user.id;
    if (bot !== process.env.DISCORD_BOT_CLIENT_ID) return [];
    const home = await client.channels.fetch(subject.parent, { force: true });
    if (home?.id !== subject.parent || home.type !== 0 || home.guildId !== guildId) return [];
    const room =
      subject.thread === home.id
        ? home
        : await client.channels.fetch(subject.thread, { force: true });
    if (
      room?.id !== subject.thread ||
      (room !== home && (room.type !== 11 || room.parentId !== home.id || room.guildId !== guildId))
    )
      return [];
    const [member, self] = await Promise.all([
      home.guild.members.fetch({ user: subject.owner, force: true }),
      home.guild.members.fetch({ user: bot, force: true }),
    ]);
    // Public threads inherit ViewChannel and ReadMessageHistory from the parent.
    const flags = [1n << 10n, 1n << 16n];
    if (
      member.id !== subject.owner ||
      self.id !== bot ||
      !home.permissionsFor(member).has(flags) ||
      !home.permissionsFor(self).has(flags)
    )
      return [];
    return room === home ? [home] : [home, room];
  });
}

/** The gateway must ignore cached messages and refresh the parent of the public thread. */
export function sourceCheck(
  client: Client<true>,
  subject: Subject,
  read = discordRead,
): SourceCheck {
  let rooms: ReturnType<typeof visibleRooms> | undefined;
  return checked(subject, read, async (ref) => {
    rooms ??= visibleRooms(client, subject);
    const visible = await rooms;
    if (Result.isError(visible)) return false;
    if (visible.value.length && ref.channel !== subject.parent && ref.channel !== subject.thread)
      return originalMessage(ref, read);
    const room = visible.value.find((item) => item.id === ref.channel);
    if (!room) return false;
    const fetched = await Result.tryPromise(() =>
      room.messages.fetch({ message: ref.source, force: true, cache: false }),
    );
    if (Result.isError(fetched)) return false;
    const post = fetched.value;
    return (
      !post.system &&
      post.guildId === guildId &&
      matches(ref, {
        id: post.id,
        channel_id: post.channelId,
        author: post.author,
        type: post.type,
        webhook_id: post.webhookId ?? undefined,
        message_reference: post.reference ?? undefined,
        edited_timestamp: post.editedTimestamp,
        content: post.content,
      })
    );
  });
}
