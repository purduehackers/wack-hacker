/** @fileoverview A single daemon owns threads, typing, reactions and terminal replies. */
import { Result } from "better-result";
import { ChannelType, type Client, type Message, PermissionFlagsBits } from "discord.js";

import { guildId } from "../shared/access.ts";
import type { Ledger } from "./ledger.ts";
import { paint, retryable } from "./paint.ts";
import { route } from "./route.ts";
import type { Settings } from "./settings.ts";
import { advance, command, contact, decode, owned, type Work } from "./work.ts";

const organizerRole = "1012751663322382438";
type Received = Extract<Work, { phase: "received" }>;
type Final = Extract<Work, { phase: "paint" }>;

/** Only an actual mention or a direct reply to this bot can activate the gateway. */
export function addressed(content: string, bot: string, mentioned: boolean, replyAuthor?: string) {
  if (replyAuthor === bot) return true;
  const direct = content.trimStart();
  return mentioned && (direct.startsWith("<@" + bot + ">") || direct.startsWith("<@!" + bot + ">"));
}

function directedAt(message: Message, bot: string) {
  return addressed(
    message.content,
    bot,
    message.mentions.users.has(bot),
    message.mentions.repliedUser?.id,
  );
}

/** Never ask Eve to interpret a status check or a stop as a new task. */
export function control(text: string) {
  if (/^(?:please )?(?:stop|cancel|abort)(?: (?:it|this|now|please))?[.!? ]*$/iu.test(text))
    return "stop";
  if (
    /^(?:status|any updates?|how(?:'s|’s| is) it going|are you (?:done|still working))[.!? ]*$/iu.test(
      text,
    )
  )
    return "status";
  return "other";
}

function answer(job: Received, text: string): Final {
  return { ...job, phase: "paint", organizer: false, thread: job.channel, text };
}

/** Bind a thread to the original message, including when a create acknowledgement was lost. */
async function promote(message: Message<true>, name: string) {
  if (message.channel.isThread()) return message.channel;
  if (message.hasThread && message.thread) return message.thread;
  const created = await Result.tryPromise(() => message.startThread({ name }));
  if (Result.isOk(created)) return created.value;
  const existing = await Result.tryPromise(() => message.guild.channels.fetch(message.id));
  if (
    Result.isOk(existing) &&
    existing.value?.isThread() &&
    existing.value.parentId === message.channelId
  )
    return existing.value;
  return message.channel;
}

/** The channel allowlist controls the pilot audience. */
export class Discord {
  readonly #client: Client<true>;
  readonly #config: Settings;
  readonly #ledger: Ledger;
  readonly #busy = new Set<string>();
  readonly #typing = new Map<string, number>();

  constructor(client: Client<true>, config: Settings, ledger: Ledger) {
    this.#client = client;
    this.#config = config;
    this.#ledger = ledger;
  }

  async receive(message: Message) {
    if (
      !message.inGuild() ||
      message.guildId !== guildId ||
      message.author.bot ||
      message.webhookId
    )
      return;
    const channel = message.channel;
    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.PublicThread) return;
    const parent = channel.isThread() ? channel.parentId : channel.id;
    if (!parent || !this.#config.DISCORD_CHANNEL_IDS.includes(parent)) return;
    const bot = this.#client.user.id;
    if (!directedAt(message, bot)) return;
    const job: Received = {
      source: message.id,
      channel: channel.id,
      owner: message.author.id,
      parent,
      phase: "received",
      at: Date.now(),
    };
    const raw = JSON.stringify(job);
    if (await this.#ledger.admit(job.source, raw)) await this.#handle(job, raw);
  }

  async #pending() {
    const records = [];
    for (const [id, raw] of await this.#ledger.entries()) {
      const parsed = decode(raw);
      if (parsed.success && parsed.data.source === id) records.push({ job: parsed.data, raw });
    }
    return records;
  }

  /** The same loop repairs lost admissions and picks up live work after a deployment. */
  async sweep() {
    for (const { job, raw } of await this.#pending()) void this.#handle(job, raw);
  }

  async #handle(job: Work, raw: string) {
    if (this.#busy.has(job.source)) return;
    this.#busy.add(job.source);
    const result = await Result.tryPromise(() => this.#step(job, raw));
    this.#busy.delete(job.source);
    if (Result.isError(result)) console.warn("Discord operation deferred");
  }

  async #control(job: Received, stop: boolean) {
    const matches = owned(
      (await this.#pending()).map((entry) => entry.job),
      job.channel,
      job.owner,
    );
    const current = matches[0];
    if (
      !current ||
      matches.length !== 1 ||
      current.source.padStart(20, "0") >= job.source.padStart(20, "0")
    )
      return answer(job, "I couldn't identify a single active request of yours here.");
    if (!stop)
      return answer(
        job,
        current.turn
          ? "Your request was still running at my last check."
          : "I've received your request. It's waiting to run.",
      );
    if (!current.turn) return answer(job, "I don't have a running turn to stop yet.");
    const result = await contact(this.#config, command(current, true));
    const sent =
      Result.isOk(result) &&
      result.value.success &&
      result.value.data.kind === "pending" &&
      result.value.data.turn === current.turn;
    return answer(job, sent ? "I requested a stop." : "I couldn't confirm a stop.");
  }

  async #prepare(job: Received) {
    return Result.tryPromise(async () => {
      const channel = await this.#client.channels.fetch(job.channel);
      if (
        !channel ||
        !(channel.type === ChannelType.GuildText || channel.isThread()) ||
        channel.guildId !== guildId
      )
        return "ignore" as const;
      const message = await channel.messages.fetch({ message: job.source, force: true });
      if (
        message.author.id !== job.owner ||
        message.author.bot ||
        !directedAt(message, this.#client.user.id)
      )
        return "ignore" as const;
      const id = this.#client.user.id;
      const content = message.content.trimStart();
      const mention = ["<@" + id + ">", "<@!" + id + ">"].find((token) =>
        content.startsWith(token),
      );
      const text = content.slice(mention?.length ?? 0).trim();
      if (message.attachments.size)
        return answer(
          job,
          "I can't open Discord uploads here yet. Paste the relevant text and I'll work from that.",
        );
      if (channel.isThread() && control(text) !== "other")
        return this.#control(job, control(text) === "stop");
      let thread = channel;
      if (!channel.isThread()) {
        const decision = await route(text);
        if (!(await this.#ledger.renew())) return "retry" as const;
        if (decision.kind === "silent") return "ignore" as const;
        if (decision.kind === "react") {
          await message.react(decision.emoji);
          return "ignore" as const;
        }
        if (decision.kind !== "work") return answer(job, decision.text);
        const created = await promote(message, decision.title);
        if (!created.isThread())
          return answer(
            job,
            "I couldn't open a thread. Start one on your message and mention me there.",
          );
        thread = created;
      }
      if (!text) return answer(job, "Yep, I'm here.");
      const member = await thread.guild.members.fetch({ user: job.owner, force: true });
      const organizer =
        member.roles.cache.has(organizerRole) &&
        this.#config.ORGANIZER_CHANNEL_IDS.includes(job.parent);
      return { ...job, phase: "ready" as const, thread: thread.id, organizer, text };
    });
  }

  async #allowed(job: Exclude<Work, Received>) {
    return Result.tryPromise(async () => {
      const target = await this.#client.channels.fetch(job.thread);
      if (
        !target ||
        (target.type !== ChannelType.GuildText && !target.isThread()) ||
        target.guildId !== guildId
      )
        return false;
      if ((target.isThread() ? target.parentId : target.id) !== job.parent) return false;
      const current = await target.guild.members.fetch({ user: job.owner, force: true });
      if (!target.permissionsFor(current).has(PermissionFlagsBits.ViewChannel)) return false;
      return (
        !job.organizer ||
        (this.#config.ORGANIZER_CHANNEL_IDS.includes(job.parent) &&
          current.roles.cache.has(organizerRole))
      );
    });
  }

  async #post(job: Final, raw: string) {
    return Result.tryPromise(async () => {
      const target = await this.#client.channels.fetch(job.thread);
      if (!target?.isSendable()) return;
      const stamp = job.attempt ?? Date.now();
      if (!retryable(stamp, Date.now())) return;
      const saved = JSON.stringify({ ...job, attempt: stamp });
      if (!(await this.#ledger.replace(job.source, raw, saved))) return;
      await target.send(paint(job.text, job.source, job.channel === job.thread));
      await this.#ledger.finish(job.source, saved);
      this.#typing.delete(job.source);
    });
  }

  async #indicate(job: Extract<Work, { phase: "ready" | "running" }>) {
    if (Date.now() - (this.#typing.get(job.source) ?? 0) > 8000) {
      this.#typing.set(job.source, Date.now());
      await Result.tryPromise(async () => {
        const target = await this.#client.channels.fetch(job.thread);
        if (target?.isThread()) await target.sendTyping();
      });
    }
  }

  async #admit(job: Received, raw: string) {
    const preparation = await this.#prepare(job);
    if (Result.isError(preparation) || preparation.value === "retry") return;
    const next = preparation.value;
    if (next === "ignore") {
      await this.#ledger.finish(job.source, raw);
      return;
    }
    const saved = JSON.stringify(next);
    if (await this.#ledger.replace(job.source, raw, saved)) await this.#step(next, saved);
  }

  async #step(job: Work, raw: string): Promise<void> {
    if (!(await this.#ledger.renew())) return;
    if (!this.#config.DISCORD_CHANNEL_IDS.includes(job.parent)) {
      this.#typing.delete(job.source);
      await this.#ledger.finish(job.source, raw);
      return;
    }
    if (
      Date.now() - job.at > 30 * 60_000 ||
      (job.phase === "paint" && job.attempt && !retryable(job.attempt, Date.now()))
    ) {
      console.warn("Expired Discord delivery needs review", job.source);
      this.#typing.delete(job.source);
      await this.#ledger.finish(job.source, raw);
      return;
    }
    if (job.phase === "received") {
      await this.#admit(job, raw);
      return;
    }
    if (job.phase !== "running") {
      const access = await this.#allowed(job);
      if (Result.isError(access)) return;
      if (!access.value) {
        this.#typing.delete(job.source);
        await this.#ledger.finish(job.source, raw);
        return;
      }
    }
    if (job.phase === "paint") {
      const output = await this.#post(job, raw);
      if (Result.isError(output)) console.warn("Discord reply needs retry", job.source);
      return;
    }
    await this.#indicate(job);
    const result = await contact(this.#config, command(job));
    if (Result.isError(result) || !result.value.success) return;
    const next = advance(job, result.value.data);
    const saved = JSON.stringify(next);
    if (
      saved !== raw &&
      (await this.#ledger.replace(job.source, raw, saved)) &&
      next.phase === "paint"
    )
      await this.#step(next, saved);
  }
}
