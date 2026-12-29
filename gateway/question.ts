/** @fileoverview Bind a Discord reply to one delivered question and its current Eve turn. */

import { Result } from "better-result";
import {
  ChannelType,
  type Client,
  type Message,
  MessageType,
  MessageReferenceType,
} from "discord.js";

import { sourceCheck } from "../agent/lib/memory/discord.ts";
import { stillVisible } from "../agent/lib/memory/recall.ts";
import { discordAuth, guildId, recheckAudience } from "../shared/access.ts";
import { includesChannel } from "../shared/discord-ids.ts";
import { recheckHistory } from "../shared/history.ts";
import { retryable } from "../shared/nonce.ts";
import { type Question, question, type QuestionAnswer } from "../shared/wire.ts";
import { control } from "./controls.ts";
import { modes } from "./features.ts";
import type { RequestData } from "./intake.ts";
import type { Ledger } from "./ledger.ts";
import { paint, paintRecord, pendingCard, repaint } from "./paint.ts";
import type { Settings } from "./settings.ts";
import { before, command, contact, decode, type Received, type Running } from "./work.ts";

const ttl = 86_400;

async function visible(client: Client<true>, job: Running, item: Question) {
  const auth = discordAuth(job);
  const memory = item.memory ?? job.memory;
  return (
    (await recheckAudience(auth)) &&
    (!item.history || (await recheckHistory(auth, item.history))) &&
    (!memory?.length || (await stillVisible(job, memory, sourceCheck(client, job))))
  );
}

/** A restart can recover the same nonce and reverse index even after a lost acknowledgement. */
export async function deliverQuestion(
  client: Client<true>,
  ledger: Ledger,
  job: Running,
  raw: string,
  item: Question,
) {
  if (!job.turn || item.id !== job.prompt || item.expiresAt <= Date.now()) return;
  const key = "question:" + item.id;
  const prior = await ledger.read(key);
  const decoded = Result.try((): unknown => (prior ? JSON.parse(prior) : pendingCard(item.id)));
  if (Result.isError(decoded)) return;
  const record = paintRecord.safeParse(decoded.value).data;
  if (!record || record.targetId !== item.id || record.terminal) return;
  const claim = crypto.randomUUID();
  const current = repaint(record, { type: "claim", claim, now: Date.now() });
  if (current === record) return;
  const saved = JSON.stringify(current);
  if (!(await ledger.cas(key, prior, saved, ttl)) || current.phase !== "claimed") return;
  const lookup = await Result.tryPromise(() => client.channels.fetch(job.thread));
  if (Result.isError(lookup)) return;
  const target = lookup.value;
  if (
    target?.type !== ChannelType.PublicThread ||
    target.guildId !== guildId ||
    target.id !== job.thread ||
    target.parentId !== job.parent ||
    !(await visible(client, job, item)) ||
    !(await ledger.replace(job.source, raw, raw)) ||
    current.attempt === undefined ||
    !retryable(current.attempt, Date.now()) ||
    item.expiresAt <= Date.now()
  )
    return;
  const post = await target.send(paint(item.text, "q" + item.id.slice(0, 24), false));
  const next = repaint(current, { type: "ack", claim, now: Date.now(), messageId: post.id });
  const reverse = "question-message:" + post.id;
  if (
    next.phase === "applied" &&
    !(await ledger.cas(reverse, undefined, item.id, ttl)) &&
    (await ledger.read(reverse)) !== item.id
  )
    return;
  await ledger.cas(key, saved, JSON.stringify(next), ttl);
}

/** Intercept only replies to this bot's recorded prompts, even without a ping. */
export async function questionReply(
  message: Message,
  config: Settings,
  ledger: Ledger,
): Promise<Received | "ignore" | "ordinary"> {
  const reference = message.reference?.messageId;
  if (
    !reference ||
    message.type !== MessageType.Reply ||
    message.channel?.type !== ChannelType.PublicThread
  )
    return "ordinary";
  const id = await ledger.read("question-message:" + reference);
  if (!id) return "ordinary";
  const parent = message.channel.parentId;
  if (
    !parent ||
    !includesChannel(config.DISCORD_CHANNEL_IDS, parent) ||
    modes(config.WACK_CONVERSATION, parent).threading !== "live" ||
    message.client.user.id !== config.DISCORD_BOT_CLIENT_ID ||
    message.guildId !== guildId ||
    message.author.bot ||
    message.system ||
    message.webhookId ||
    message.reference?.type === MessageReferenceType.Forward ||
    message.reference?.channelId !== message.channelId ||
    !question.shape.id.safeParse(id).success
  )
    return "ignore";
  return {
    phase: "received",
    owner: message.author.id,
    channel: message.channelId,
    parent,
    at: Date.now(),
    source: message.id,
    implicit: true,
    reference,
    answerTo: id,
  };
}

async function liveQuestion(ledger: Ledger, job: Received, reference: string) {
  return (await ledger.entries()).flatMap(([source, raw]) => {
    const row = decode(raw).data;
    return row?.phase === "running" &&
      row.source === source &&
      row.prompt === job.answerTo &&
      row.thread === job.channel &&
      row.parent === job.parent &&
      row.owner === job.owner &&
      row.progress?.phase === "waiting-for-input" &&
      before(source, reference)
      ? [{ row, raw }]
      : [];
  });
}

/** Only one reply can win. Redelivering that same message recovers a lost response. */
export async function reserveQuestion(
  ledger: Ledger,
  job: Received,
  text: string,
): Promise<QuestionAnswer | "retry" | "ignore"> {
  if (
    !job.reference ||
    !job.answerTo ||
    !before(job.reference, job.source) ||
    (await ledger.read("question-message:" + job.reference)) !== job.answerTo
  )
    return "ignore";
  const candidates = await liveQuestion(ledger, job, job.reference);
  const live = candidates[0];
  if (!live || candidates.length !== 1) return "ignore";
  const reservation = "question-answer:" + job.answerTo;
  if (
    !(await ledger.cas(reservation, undefined, job.source, ttl)) &&
    (await ledger.read(reservation)) !== job.source
  )
    return "ignore";
  const pinned = command(live.row, true);
  if (pinned.action !== "stop" || !(await ledger.replace(live.row.source, live.raw, live.raw)))
    return "retry";
  return {
    ...pinned,
    action: "answer-question",
    actor: job.owner,
    id: job.answerTo,
    text,
    ...(control(text) === "stop" && { cancel: true }),
  };
}

/** Never reinterpret a failed answer as a fresh request. */
export async function submitQuestion(
  ledger: Ledger,
  config: Settings,
  job: Received,
  data: RequestData,
): Promise<"retry" | "ignore"> {
  if (
    modes(config.WACK_CONVERSATION, job.parent).threading !== "live" ||
    !data.text ||
    data.text.length > 2000 ||
    data.files.length
  )
    return "ignore";
  const op = await reserveQuestion(ledger, job, data.text);
  if (op === "ignore" || op === "retry") return op;
  const result = await contact(config, op);
  return Result.isError(result) || !result.value.success ? "retry" : "ignore";
}
