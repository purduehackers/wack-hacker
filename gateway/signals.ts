/** @fileoverview Read live evidence again before a scheduled delivery. Jobs store opaque keys only. */
import { Result } from "better-result";
import { ChannelType, type Message, PermissionFlagsBits, type TextChannel } from "discord.js";

import { commitmentContent } from "../agent/lib/memory/commitments.ts";
import { guildId, organizerRole } from "../shared/access.ts";
import { database } from "../shared/database.ts";
import { discordId } from "../shared/policy.ts";
import { reminderContent } from "../shared/reminders.ts";
import { quietMs, triggerKey, triggerMatches, type Occurrence } from "../shared/routines.ts";
import { auditEvent } from "./event-audit.ts";

export interface Evidence {
  research?: string;
  discussion?: string;
  prompt?: boolean | undefined;
  text: string;
  channel: string;
}

const excluded =
  /<@|@everyone|@here|\b(?:wack|no (?:ai|bots?)|humans? only|password|secret|token)\b/iu;

/** Limit unsolicited help to ordinary, unedited human messages. */
export function ambientCandidate(message: Message, bot: string) {
  const prompt = message.content.trim();
  return (
    message.guildId === guildId &&
    discordId.safeParse(message.id).success &&
    discordId.safeParse(message.author.id).success &&
    message.channel.type === ChannelType.GuildText &&
    message.author.id !== bot &&
    !message.author.bot &&
    !message.webhookId &&
    !message.system &&
    !message.editedTimestamp &&
    !message.reference &&
    !message.hasThread &&
    !message.attachments.size &&
    !message.mentions.users.size &&
    !message.mentions.roles.size &&
    prompt.length <= 800 &&
    !excluded.test(prompt)
  );
}

/** Only a suspected discrepancy prompts a check. The question supplies no calendar facts. */
export function calendarQuestion(message: Message, bot: string) {
  const prompt = message.content.trim();
  return (
    ambientCandidate(message, bot) &&
    /\bhack\s*night\b/iu.test(prompt) &&
    /\b(?:room|location|time|calendar|website|discord|listings?|event|date)\b/iu.test(prompt) &&
    /\b(?:wrong|incorrect|different|mismatch|conflict|inconsistent|match|disagree|outdated)\b/iu.test(
      prompt,
    ) &&
    (prompt.endsWith("?") || /^(?:wait[,\s]+)?(?:does|did|is|are|why|can|could)\b/iu.test(prompt))
  );
}

async function organizer(room: TextChannel, author: string) {
  const member = await Result.tryPromise(() =>
    room.guild.members.fetch({ user: author, force: true }),
  );
  return (
    Result.isOk(member) &&
    member.value.id === author &&
    !member.value.pending &&
    !member.value.user.bot &&
    member.value.roles.cache.has(organizerRole) &&
    room.permissionsFor(member.value).has(PermissionFlagsBits.ViewChannel)
  );
}

/** A mismatch can change while the worker waits for the channel budget. */
async function provider(
  room: TextChannel,
  job: Occurrence,
  options: {
    now: number;
    audit: typeof auditEvent;
    bot: string;
    optOuts: readonly string[];
  },
) {
  const event = await options.audit(room, options.now);
  if (!event) return "";
  const history = await Result.tryPromise(() => room.messages.fetch({ limit: 50, cache: false }));
  if (Result.isError(history)) return "";
  const source = job.sourceId ? history.value.first() : undefined;
  if (
    job.sourceId &&
    (!source ||
      source.id !== job.sourceId ||
      source.channelId !== room.id ||
      source.createdTimestamp !== job.scheduledAt - quietMs ||
      !calendarQuestion(source, options.bot) ||
      options.optOuts.includes(source.author.id) ||
      !(await organizer(room, source.author.id)))
  )
    return "";
  const signal = {
    ...event,
    destinationId: room.id,
    scheduledAt: job.scheduledAt,
    ...(source && { sourceId: source.id }),
  };
  if (!triggerMatches(job, signal)) return "";
  if (
    history.value.some(
      (message) =>
        (!source || message.id !== source.id) &&
        message.createdTimestamp >= job.scheduledAt - quietMs &&
        (!!source ||
          /\bhack\s*night\b|\b(?:fixed|resolved|corrected|updated)\b/iu.test(message.content)),
    )
  )
    return "";
  return signal.text;
}

/** Never widen a thread's audience by falling back to the parent when a source disappears. */
export async function currentSignal(
  room: TextChannel,
  job: Occurrence & { optOuts?: readonly string[] },
  now: number,
  bot: string,
  audit = auditEvent,
): Promise<Evidence> {
  const empty = { text: "", channel: room.id };
  const key = triggerKey(job);
  if (!key || room.id !== job.destinationId || now < job.scheduledAt || now >= job.expiresAt)
    return empty;
  if (job.routineId === "provider-event") {
    const text = await provider(room, job, { now, audit, bot, optOuts: job.optOuts ?? [] });
    return { text, channel: room.id };
  }
  const db = database();
  if (!db) return empty;
  if (job.routineId === "commitment-due") {
    const note = await commitmentContent(db, key, now);
    if (!note || !triggerMatches(job, note)) return empty;
    return { text: note.text, channel: note.threadId };
  }
  const reminder = await reminderContent(db, bot, key, now);
  if (!reminder || !triggerMatches(job, reminder)) return empty;
  return {
    text: reminder.text,
    channel: reminder.destinationId,
    ...(reminder.prompt && { prompt: true }),
  };
}
