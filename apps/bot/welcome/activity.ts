/** @fileoverview Measure human replies independently of the DM queue. Only an exchange with another person counts. */

import { DISCORD_IDS } from "@wack/discord/constants.ts";
import { Result } from "better-result";
import { ChannelType, MessageType, type Message } from "discord.js";

import { defineEvent } from "../framework/events.ts";
import { excerpt, nextNight, peerFor, type ReadPosts } from "./discovery.ts";
import { week, type Session, type WelcomeStore } from "./store.ts";

const { INTRODUCTIONS, SHIP } = DISCORD_IDS.channels;
export interface PostEvent {
  author: string;
  id: string;
  at: number;
  url: string;
  room: string;
  joined?: number | undefined;
  thread?: string | undefined;
  reply?: string | undefined;
}

type Notify = (state: Session, content: string, event: string) => Promise<void>;

/** An older peer still counts when they reply to a newcomer in a suggested discussion. */
async function replies(store: WelcomeStore, post: PostEvent, notify: Notify) {
  const { thread, reply, author, id, at } = post;
  if (!thread && !reply) return;
  const target = thread ?? reply ?? "";
  const direct = reply ?? "";
  const owner = await store.one(
    `UPDATE welcome_sessions SET reply=?
 WHERE bot=? AND member<>? AND intro=? AND reply IS NULL AND phase='active' AND joined BETWEEN ? AND ? RETURNING *`,
    id,
    store.bot,
    author,
    target,
    at - week + 1,
    at,
  );
  if (owner)
    await notify(owner, `someone replied to your intro!! [jump back in](${post.url}) :)`, id);
  const connected = await store.one(
    `UPDATE welcome_sessions SET conversation=? WHERE bot=? AND phase='active'
 AND joined BETWEEN ? AND ? AND conversation IS NULL AND
 ((member=? AND reply IS NOT NULL AND (intro=? OR reply=?)) OR (member<>? AND contact=?)) RETURNING *`,
    at,
    store.bot,
    at - week + 1,
    at,
    author,
    target,
    direct,
    author,
    direct,
  );
  if (connected)
    await notify(
      connected,
      "you’ve met someone!! want to keep building together? " + (await nextNight(at)),
      id,
    );
}

/** Use the public thread root or direct reference to attribute each reply. */
export async function activity(
  store: WelcomeStore,
  post: PostEvent,
  read: ReadPosts,
  notify: Notify,
) {
  const { author, id, at, joined, room } = post;
  const target = post.thread ?? post.reply;
  if (!joined || at - joined < 2 * week) {
    await store.db.execute({
      sql: `UPDATE welcome_sessions SET
 posted=CASE WHEN joined>? THEN COALESCE(posted,?) ELSE posted END,
 week_two=CASE WHEN joined<=? THEN COALESCE(week_two,?) ELSE week_two END,
 contact=CASE WHEN joined>? AND suggested=? THEN COALESCE(contact,?) ELSE contact END
 WHERE bot=? AND member=? AND joined BETWEEN ? AND ? AND phase='active'`,
      args: [
        at - week,
        at,
        at - week,
        at,
        at - week,
        target ?? "",
        id,
        store.bot,
        author,
        at - 2 * week + 1,
        at,
      ],
    });
  }
  if (room !== INTRODUCTIONS && room !== SHIP) return;
  if (target) {
    await replies(store, post, notify);
    return;
  }
  if (room !== INTRODUCTIONS || (joined && at - joined >= week)) return;
  const state = await store.one(
    `UPDATE welcome_sessions SET intro=? WHERE bot=? AND member=? AND intro IS NULL
 AND phase='active' AND joined BETWEEN ? AND ? RETURNING *`,
    id,
    store.bot,
    author,
    at - week + 1,
    at,
  );
  if (!state) return;
  const suggestion = await peerFor(state, read, at);
  if (!suggestion) return;
  const { post: match, label } = suggestion;
  const recorded = await store.one(
    "UPDATE welcome_sessions SET suggested=? WHERE id=? AND phase='active' AND reply IS NULL RETURNING *",
    match.id,
    state.id,
  );
  if (recorded)
    await notify(
      recorded,
      `hey you posted!! [${label}](${match.url})\n> ${excerpt(match)}\n\nwhat would you like to ask them about it?`,
      id,
    );
}

/** The community event router already checks the application, parent channel and guild. */
export function participation(store: WelcomeStore, read: ReadPosts, notify: Notify) {
  return defineEvent({
    name: "welcome-activity",
    kind: "message",
    matches: (message: Message) =>
      !message.system &&
      (message.type === MessageType.Default || message.type === MessageType.Reply),
    async handle(message) {
      const thread =
        message.channel.type === ChannelType.PublicThread ? message.channel : undefined;
      const parent = thread?.parent ?? message.channel;
      if (
        !message.inGuild() ||
        !("permissionsFor" in parent) ||
        !parent.permissionsFor(message.guild.roles.everyone)?.has("ViewChannel")
      )
        return Result.ok();
      await activity(
        store,
        {
          author: message.author.id,
          id: message.id,
          at: message.createdTimestamp,
          room: parent.id,
          url: message.url,
          joined: message.member?.joinedTimestamp ?? undefined,
          thread: thread?.id,
          reply: message.reference?.messageId,
        },
        read,
        notify,
      );
      return Result.ok();
    },
  });
}
