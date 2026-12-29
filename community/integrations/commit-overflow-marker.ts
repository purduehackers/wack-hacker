/** @fileoverview A slash command binds a publication request to one project owner and update. */

import { Result } from "better-result";
import {
  ChannelType,
  MessageType,
  PermissionFlagsBits,
  type ChatInputCommandInteraction,
  type Message,
} from "discord.js";

import { grantSave, revokeSave } from "../../shared/core/commit-overflow.ts";
import { isOptedOut } from "../../shared/core/privacy.ts";
import type { RedisClient } from "../../shared/core/redis/client.ts";
import { guildId } from "../../shared/discord-members.ts";
import { commitEnabled, publicForum } from "../commit.ts";
import type { CommandRuntime } from "../framework/commands.ts";
import { channelPolicy, discordId, type Settings } from "../settings.ts";
import { allowedReactor, isMarker, seasonThread } from "./commit-overflow.ts";

type Operation = "save" | "unsave";
const unavailable =
  "I can't verify access to change this update. Check the project, your role and publishing preferences.";
const unknown =
  "I couldn't confirm the marker change. Check the reactions on the post before trying again.";
const forumOnly = "Use this in your Commit Overflow project thread.";
const closes = Date.parse("2027-01-12T06:00:00-05:00");
/** A link must point into the current thread in this guild, even when an organizer asks. */
export function updateId(thread: string, input: string) {
  const prefix = "https://discord.com/channels/" + guildId + "/" + thread + "/";
  return discordId.safeParse(input.startsWith(prefix) ? input.slice(prefix.length) : input).data;
}

interface Target {
  parent: string;
  thread: string;
  owner: string;
  message: string;
  actor: string;
  posted: number;
}

type MarkerStore = Pick<RedisClient, "get" | "set" | "del">;

interface Access {
  renew: () => Promise<boolean>;
  add: () => Promise<unknown>;
  remove: readonly (() => Promise<unknown>)[];
}

/** Reserve the owner grant before adding a reaction, and revoke it before removal. */
export async function changeMarker(
  operation: Operation,

  target: Target,
  access: Access,
  redis: MarkerStore,
) {
  const { actor, owner, thread, message, posted } = target;
  if (!(await access.renew())) return unavailable;
  const grant = { by: actor, owner, thread, at: Date.now() };

  if (operation === "unsave") {
    await revokeSave(redis, message);
    for (const remove of access.remove) {
      if (!(await access.renew())) return unknown;
      const outcome = await Result.tryPromise(remove);
      if (Result.isError(outcome)) return unknown;
    }
    return access.remove.length
      ? "Removed the green markers. Check the site after the next sync."
      : "No green markers remain on that post.";
  }
  if (posted >= closes)
    return "This update came after the season closed on January 12 at 6 am Indianapolis time.";
  await grantSave(redis, message, grant);
  const authorized = await Result.tryPromise(access.renew);
  if (Result.isError(authorized) || !authorized.value) {
    await revokeSave(redis, message);
    return unavailable;
  }
  const marked = await Result.tryPromise(access.add);
  if (Result.isError(marked)) {
    await revokeSave(redis, message);
    return unknown;
  }
  return "Marked 🟩. The site confirms an accepted update with ✅.";
}

function ownerUpdate(message: Message, owner: string, thread: string) {
  return (
    message.guildId === guildId &&
    message.channelId === thread &&
    message.id !== thread &&
    message.author.id === owner &&
    !message.author.bot &&
    !message.webhookId &&
    (message.type === MessageType.Default || message.type === MessageType.Reply)
  );
}

function markers(message: Message) {
  return [...message.reactions.cache.values()].filter(({ emoji }) =>
    isMarker(emoji.name ?? undefined, emoji.id ?? undefined),
  );
}

interface Scope {
  config: Settings;
  runtime: CommandRuntime;
  redis: RedisClient;
  secret: string | undefined;
}

function eligible(post: Message, owner: string, thread: string, operation: Operation) {
  if (!ownerUpdate(post, owner, thread)) return false;
  const marked = markers(post).length > 0;
  return operation === "unsave" ? marked : !marked && !post.reactions.cache.get("✅")?.me;
}

function projectThread(interaction: ChatInputCommandInteraction) {
  const room = interaction.channel;
  if (
    interaction.guildId === guildId &&
    room?.type === ChannelType.PublicThread &&
    room.guildId === guildId &&
    room.id === interaction.channelId &&
    !room.archived &&
    !room.locked
  )
    return Result.ok(room);
  return Result.err(forumOnly);
}

async function serialized(
  operation: Operation,

  target: Target,
  access: Access,
  redis: RedisClient,
) {
  const key = "community:commit-overflow:change:" + target.message;
  const token = crypto.randomUUID();
  const acquired = await redis.set(key, token, { nx: true, ex: 180 });
  if (acquired !== "OK") return "A marker change for this update is still in progress.";
  const checked = {
    ...access,
    renew: async () => (await redis.get(key)) === token && access.renew(),
  };
  const result = await Result.tryPromise(() => changeMarker(operation, target, checked, redis));
  await redis.eval(
    "if redis.call('GET', KEYS[1])==ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
    [key],
    [token],
  );
  return Result.isOk(result) ? result.value : unknown;
}

/** The writer reserves this interaction before delegation. Only the selected owner's work qualifies. */
export async function markUpdate(
  interaction: ChatInputCommandInteraction,
  operation: Operation,
  { config, runtime, redis, secret }: Scope,
) {
  const current = projectThread(interaction);
  if (Result.isError(current)) return current.error;
  const room = current.value;
  if (!room.parentId || !room.ownerId) return forumOnly;
  const actor = interaction.user.id;
  const owner = room.ownerId;
  const thread = room.id;
  const parent = room.parentId;
  if (!seasonThread(room) || !commitEnabled(config, secret)) return forumOnly;
  if (!channelPolicy(parent, config).capabilities.includes("public.create")) return unavailable;
  const renew = async () => {
    if (room.archived || room.locked || room.ownerId !== owner || room.parentId !== parent)
      return false;
    if (!commitEnabled(config, secret) || !(await publicForum(interaction.client))) return false;
    const fetched = await Result.tryPromise(() =>
      room.guild.members.fetch({ user: actor, force: true }),
    );
    if (Result.isError(fetched)) return false;
    const member = fetched.value;
    return (
      member.id === actor &&
      !member.pending &&
      !member.user.bot &&
      allowedReactor(actor, owner, [...member.roles.cache.keys()]) &&
      !!room
        .permissionsFor(member)
        ?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]) &&
      !(await isOptedOut(redis, owner)) &&
      runtime.renew()
    );
  };
  if (!(await renew())) return unavailable;
  const link = interaction.options.getString("message");
  const id = link && updateId(thread, link.trim());
  if (link && !id) return "Use an update ID or a Discord link inside this project thread.";

  const lookup = await Result.tryPromise(async () =>
    id
      ? await room.messages.fetch({ message: id, force: true })
      : (await room.messages.fetch({ limit: 100, cache: false })).find((post) =>
          eligible(post, owner, thread, operation),
        ),
  );
  if (Result.isError(lookup)) return unavailable;
  const selected = lookup.value;
  if (!selected || (id && selected.id !== id) || !ownerUpdate(selected, owner, thread))
    return "I couldn't find a matching update by this project owner. The opening post doesn't count.";
  if (operation === "save" && selected.reactions.cache.get("✅")?.me)
    return "The site already accepted this post.";
  const remove = markers(selected).map((reaction) => () => reaction.remove());
  return serialized(
    operation,

    { actor, owner, thread, parent, message: selected.id, posted: selected.createdTimestamp },
    {
      renew,
      remove,
      add: () => selected.react("🟩"),
    },
    redis,
  );
}
