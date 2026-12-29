/** @fileoverview A slash command binds a publication request to one project owner and update. */
import { createHmac } from "node:crypto";

import { Result } from "better-result";
import {
  ChannelType,
  MessageType,
  PermissionFlagsBits,
  type ChatInputCommandInteraction,
  type Message,
} from "discord.js";
import { z } from "zod";

import { guildId } from "../../shared/discord-members.ts";
import { commitEnabled, publicForum } from "../commit.ts";
import { grantSave, revokeSave, type SaveGrant } from "../core/commit-overflow.ts";
import { isOptedOut } from "../core/privacy.ts";
import type { RedisClient } from "../core/redis/client.ts";
import type { CommandRuntime } from "../framework/commands.ts";
import {
  channelPolicy,
  discordId,
  organizerDestination,
  recheckOrganizer,
  type Settings,
} from "../settings.ts";
import { allowedReactor, isMarker, seasonThread, signedRequest } from "./commit-overflow.ts";

type Operation = "save" | "unsave";
const unavailable =
  "I can't verify access to change this update. Check the project, your role and publishing preferences.";
const unknown =
  "I couldn't confirm the marker change. Check the reactions on the post before trying again.";
const forumOnly =
  "Use this in your Commit Overflow project thread. Organizers can use rehearse:true in a private test thread.";
const closes = Date.parse("2027-01-12T06:00:00-05:00");
const pilotForum = "1463772489380401310";
const pilotEndpoint = "https://wack-devver-commit.vercel.app/api/discord";
const pending =
  "The rehearsal needs review. I won't send another snapshot until its status is confirmed.";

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

interface Pilot {
  url: string | undefined;
  secret: string | undefined;
  otherKeys: readonly (string | undefined)[];
  request: (url: string, init: RequestInit) => Promise<Response>;
}

interface Access {
  renew: () => Promise<boolean>;
  add: () => Promise<unknown>;
  remove: readonly (() => Promise<unknown>)[];
  pilot?: Pilot;
}

/** Each update gets a separate synthetic project. The site replaces all posts on every sync. */
function demoSnapshot(operation: Operation, message: string, secret: string) {
  const suffix = createHmac("sha256", secret)
    .update("rehearsal:" + message)
    .digest()
    .readBigUInt64BE()
    .toString()
    .padStart(17, "0")
    .slice(-17);
  const owner = "8" + suffix;
  const posted = Date.parse("2026-12-28T18:00:00Z");
  const post = {
    message: "7" + suffix,
    author: owner,
    posted,
    content: "Synthetic test update",
    attachments: [],
    replies: 0,
  };
  return {
    guild: guildId,
    forum: pilotForum,
    thread: "9" + suffix,
    owner,
    observed: Date.now(),
    title: "Devver rehearsal",
    created: posted,
    posts: operation === "save" ? [post] : [],
  };
}

async function demoAccepted(
  pilot: Pilot,
  secret: string,
  snapshot: ReturnType<typeof demoSnapshot>,
) {
  const response = await pilot.request(pilotEndpoint, {
    ...signedRequest(JSON.stringify(snapshot), secret),
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) return false;
  const body = await Result.tryPromise(() => response.json());
  if (Result.isError(body)) return false;
  const receipt = z
    .object({ state: z.literal("ok"), accepted: z.array(z.string()) })
    .safeParse(body.value);
  return (
    receipt.success &&
    receipt.data.accepted.length === snapshot.posts.length &&
    receipt.data.accepted[0] === snapshot.posts[0]?.message
  );
}

async function rehearse(
  operation: Operation,
  target: Target,
  access: Access,
  redis: MarkerStore,
  grant: SaveGrant,
) {
  const { pilot } = access;
  const key = ["community", "rehearsal", "commit-overflow", target.thread, target.message].join(
    ":",
  );
  const reservation = key + ":pending";
  if (target.parent !== pilotForum) return forumOnly;
  if (pilot) {
    const secret = pilot.secret?.trim();
    if (
      pilot.url !== pilotEndpoint ||
      !secret ||
      secret.length < 32 ||
      pilot.otherKeys.includes(secret)
    )
      return "The private rehearsal site needs a separate signing key and endpoint.";
    const snapshot = demoSnapshot(operation, target.message, secret);
    // Only a confirmed acknowledgement can clear the reservation after dispatch.
    const claim = await redis.set(
      reservation,
      { operation, observed: snapshot.observed, thread: snapshot.thread },
      { nx: true },
    );
    if (claim !== "OK") return pending;
    const authorized = await Result.tryPromise(access.renew);
    if (Result.isError(authorized) || !authorized.value) {
      await redis.del(reservation);
      return unavailable;
    }
    const confirmed = await Result.tryPromise(() => demoAccepted(pilot, secret, snapshot));
    if (Result.isError(confirmed) || !confirmed.value) return pending;
  }
  if (operation === "save") await redis.set(key, grant, { ex: 86_400 });
  else await redis.del(key);
  if (pilot) await redis.del(reservation);
  const update = operation === "save" ? "Rehearsal saved for 24 hours." : "Rehearsal cleared.";
  return (
    update +
    (pilot
      ? " The pilot site confirmed the synthetic update. No Discord content was uploaded."
      : " No Discord reaction or website change.")
  );
}

/** A temporary rehearsal never changes a real grant or sends a reaction to Discord. */
export async function changeMarker(
  operation: Operation,
  rehearsal: boolean,
  target: Target,
  access: Access,
  redis: MarkerStore,
) {
  const { actor, owner, thread, message, posted } = target;
  if (!(await access.renew())) return unavailable;
  const grant = { by: actor, owner, thread, at: Date.now() };
  if (rehearsal) return rehearse(operation, target, access, redis, grant);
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
  rehearsal: boolean,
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
  const result = await Result.tryPromise(() =>
    changeMarker(operation, rehearsal, target, checked, redis),
  );
  await redis.eval(
    "if redis.call('GET', KEYS[1])==ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0",
    [key],
    [token],
  );
  return Result.isOk(result) ? result.value : rehearsal ? pending : unknown;
}

function pilotSite(config: Settings): Pick<Access, "pilot"> {
  const url = process.env.COMMIT_OVERFLOW_PILOT_URL;
  const secret = process.env.COMMIT_OVERFLOW_PILOT_SECRET;
  if (url === undefined && secret === undefined) return {};
  const otherKeys = [
    config.DISCORD_BOT_TOKEN,
    config.REDIS_URL,
    process.env.COMMIT_OVERFLOW_SECRET?.trim(),
    process.env.COMMIT_OVERFLOW_READER_SECRET?.trim(),
  ];
  return { pilot: { url, secret, otherKeys, request: fetch } };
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
  const rehearsal = interaction.options.getBoolean("rehearse") ?? false;
  if (
    rehearsal
      ? parent !== pilotForum || !organizerDestination(parent, config)
      : !seasonThread(room) || !commitEnabled(config, secret)
  )
    return forumOnly;
  if (!channelPolicy(parent, config).capabilities.includes("public.create")) return unavailable;
  const renew = async () => {
    if (room.archived || room.locked || room.ownerId !== owner || room.parentId !== parent)
      return false;
    if (rehearsal) {
      if (!(await recheckOrganizer(config, { owner: actor, thread, parent }, "organization.draft")))
        return false;
    } else if (!commitEnabled(config, secret) || !(await publicForum(interaction.client)))
      return false;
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
  if (rehearsal && !id) return "Give the ID or link of the project owner's update to rehearse.";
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
  if (!rehearsal && operation === "save" && selected.reactions.cache.get("✅")?.me)
    return "The site already accepted this post.";
  const remove = markers(selected).map((reaction) => () => reaction.remove());
  return serialized(
    operation,
    rehearsal,
    { actor, owner, thread, parent, message: selected.id, posted: selected.createdTimestamp },
    {
      ...pilotSite(config),
      renew,
      remove,
      add: () => selected.react("🟩"),
    },
    redis,
  );
}
