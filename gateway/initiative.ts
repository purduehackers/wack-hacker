/** @fileoverview The gateway waits for people first. No routine receives a member's authority or an Eve session. */
import { createHash } from "node:crypto";

import type { LanguageModel } from "ai";
import { Result } from "better-result";
import {
  ChannelType,
  type Client,
  GuildScheduledEventEntityType,
  GuildScheduledEventStatus,
  type Message,
  PermissionFlagsBits,
  type TextChannel,
} from "discord.js";
import { z } from "zod";

import { guildId } from "../shared/access.ts";
import { database } from "../shared/database.ts";
import { channelPolicy, discordId, type ChannelPolicy } from "../shared/policy.ts";
import { RoutineStore, type Claim } from "../shared/routine-store.ts";
import {
  authorized,
  deferHelp,
  localDay,
  quietMs,
  plans,
  scheduled,
  type Occurrence,
} from "../shared/routines.ts";
import { modes } from "./features.ts";
import type { Ledger } from "./ledger.ts";
import { paint } from "./paint.ts";
import { needsWork, route } from "./route.ts";
import type { Settings } from "./settings.ts";

const usage = z.strictObject({
  at: z.int().nonnegative(),
  spent: z.array(z.string().max(128)),
});
const hour = 3_600_000;
const offer = "I can help debug this. Tag me with what you tried and the error you're seeing.";
const project =
  "What are you building this week? Share a screenshot or a blocker someone here could help with.";
const permissions = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.SendMessages,
];
const technical =
  /\b(?:git|github|vs code|typescript|javascript|react|node|bun|npm|python|rust|java|css|api|code|compiler|error|debug|build|deploy|esp32|arduino|pcb|cad|blender|figma|3d print)\b/iu;
const question = /^(?:how|why|what|where|does|can|could|anyone|has anyone|is there)\b.+\?$/iu;
const excluded =
  /<@|@everyone|@here|\b(?:wack|no (?:ai|bots?)|humans? only|password|secret|token)\b/iu;

interface Options {
  now?: () => number;
  policy?: (parent: string) => ChannelPolicy;
  plans?: () => ReturnType<typeof plans>;
  store?: RoutineStore;
  model?: LanguageModel;
}

function ambient(message: Message, bot: string) {
  const prompt = message.content.trim();
  return (
    message.guildId === guildId &&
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
    question.test(prompt) &&
    technical.test(prompt) &&
    !excluded.test(prompt) &&
    !needsWork(prompt)
  );
}

/** One fenced compare-and-set covers the channel's daily count and cooldown across all routines. */
export async function budget(
  ledger: Ledger,
  job: Occurrence,
  policy: ChannelPolicy,
  now: number,
  reserve = false,
) {
  const key = "initiative:" + job.destinationId;
  const before = await ledger.read(key);
  const decoded = Result.try((): unknown => JSON.parse(before ?? '{"at":0,"spent":[]}'));
  if (Result.isError(decoded)) return false;
  const parsed = usage.safeParse(decoded.value);
  if (!parsed.success || policy.dailyBudget <= 0) return false;
  const { at, spent } = parsed.data;
  if (at > now) return false;
  const sameDay = localDay(at) === localDay(now);
  if (!sameDay && spent.includes(job.occurrenceId)) return false;
  const today = sameDay ? spent : [];
  const already = today.includes(job.occurrenceId);
  if (!already && today.length >= policy.dailyBudget) return false;
  if (spent.length && spent.at(-1) !== job.occurrenceId && now - at < policy.cooldownSeconds * 1000)
    return false;
  if (!reserve) return true;
  const ids = today.filter((id) => id !== job.occurrenceId);
  ids.push(job.occurrenceId);
  return ledger.cas(
    key,
    before,
    JSON.stringify({ at: now, spent: ids }),
    Math.max(172_800, policy.cooldownSeconds),
  );
}

async function destination(client: Client<true>, job: Occurrence) {
  const result = await Result.tryPromise(async () => {
    const room = await client.channels.fetch(job.destinationId, { force: true });
    if (
      room?.id !== job.destinationId ||
      room.type !== ChannelType.GuildText ||
      room.guildId !== guildId
    )
      return "unavailable" as const;
    await room.guild.roles.fetch();
    const bot = await room.guild.members.fetch({ user: client.user.id, force: true });
    const canView = PermissionFlagsBits.ViewChannel;
    if (
      bot.id !== client.user.id ||
      !room.permissionsFor(bot).has(permissions) ||
      !room.permissionsFor(room.guild.roles.everyone).has(canView)
    )
      return "unavailable" as const;
    if (job.speakerId) {
      const author = await room.guild.members.fetch({ user: job.speakerId, force: true });
      if (author.id !== job.speakerId || !room.permissionsFor(author).has(canView))
        return "unavailable" as const;
    }
    return room;
  });
  return Result.isOk(result) ? result.value : ("unavailable" as const);
}

/** Only an imminent public guild event can supply a time. Never echo names or descriptions. */
async function reminder(room: TextChannel, now: number) {
  const calendar = await Result.tryPromise(() =>
    room.guild.scheduledEvents.fetch({ cache: false, withUserCount: false }),
  );
  if (Result.isError(calendar)) return "";
  const candidates = calendar.value.filter(
    (event) =>
      event.guildId === guildId &&
      event.entityType === GuildScheduledEventEntityType.External &&
      event.status === GuildScheduledEventStatus.Scheduled &&
      /^hack night\b/iu.test(event.name) &&
      !!event.scheduledStartTimestamp &&
      event.scheduledStartTimestamp > now &&
      event.scheduledStartTimestamp < now + 6 * hour,
  );
  const event = candidates.first();
  if (candidates.size !== 1 || !event?.scheduledStartTimestamp) return "";
  return (
    "Hack Night starts <t:" +
    Math.floor(event.scheduledStartTimestamp / 1000) +
    ":R>. https://discord.com/events/" +
    guildId +
    "/" +
    event.id
  );
}

/** Any intervening response, edit, deletion or new thread yields the floor to people. */
async function investigate(room: TextChannel, job: Occurrence, now: number, bot: string) {
  const result = await Result.tryPromise(() =>
    room.messages.fetch({ limit: job.sourceId ? 1 : 50, cache: false }),
  );
  if (Result.isError(result)) return "";
  const recent = result.value;
  const latest = recent.first();
  if (job.routineId === "unanswered-help") {
    if (
      !latest ||
      latest.id !== job.sourceId ||
      latest.channelId !== room.id ||
      latest.author.id !== job.speakerId ||
      latest.createdTimestamp !== job.scheduledAt - quietMs ||
      !ambient(latest, bot)
    )
      return "";
    return latest.content.trim();
  }
  if (job.routineId === "project-checkin")
    return latest && latest.createdTimestamp > now - hour / 2 ? "" : project;
  if (
    recent.some(
      (message) =>
        message.createdTimestamp > now - 6 * hour && /\bhack night\b/iu.test(message.content),
    )
  )
    return "";
  return reminder(room, now);
}

async function prepare(
  job: Occurrence,
  evidence: string,
  policy: ChannelPolicy,
  model?: LanguageModel,
) {
  if (job.routineId !== "unanswered-help") return evidence;
  if (policy.initiative === "suggest") return offer;
  let fallback = false;
  const answer = await route(evidence, model, {
    social: false,
    environment: { capabilities: ["public.read", "public.create"] },
    onFallback: () => {
      fallback = true;
    },
  });
  if (fallback || (answer.kind !== "reply" && answer.kind !== "clarify")) return "";
  return answer.text;
}

/** The store quarantines unknown submissions so another gateway cannot repeat them. */
export class Initiative {
  readonly #client: Client<true>;
  readonly #config: Settings;
  readonly #ledger: Ledger;
  readonly #policy: (parent: string) => ChannelPolicy;
  readonly #plans: () => ReturnType<typeof plans>;
  readonly #now: () => number;
  readonly #model: LanguageModel | undefined;
  #store: RoutineStore | undefined;
  #next = 0;
  #busy = false;

  constructor(client: Client<true>, config: Settings, ledger: Ledger, options: Options = {}) {
    this.#client = client;
    this.#config = config;
    this.#ledger = ledger;
    this.#policy = options.policy ?? channelPolicy;
    this.#plans = options.plans ?? plans;
    this.#now = options.now ?? Date.now;
    this.#store = options.store;
    this.#model = options.model;
  }

  #storage() {
    if (!this.#store) {
      const db = database();
      if (db) this.#store = new RoutineStore(db, this.#config.DISCORD_BOT_CLIENT_ID);
    }
    return this.#store;
  }

  #live(parent: string) {
    const flags = modes(this.#config.WACK_CONVERSATION, parent);
    return (
      this.#config.DISCORD_CHANNEL_IDS.includes(parent) &&
      !this.#config.ORGANIZER_CHANNEL_IDS.includes(parent) &&
      this.#client.user.id === this.#config.DISCORD_BOT_CLIENT_ID &&
      flags.inline === "live" &&
      flags.social === "live"
    );
  }

  #current(job: Occurrence) {
    const target = job.destinationId;
    const now = this.#now();
    if (!this.#live(target) || now < job.scheduledAt || now >= job.expiresAt) return false;
    const config = this.#plans();
    if (!authorized(job, config[target], this.#policy(target))) return false;
    return (
      job.routineId === "unanswered-help" ||
      scheduled(now, config, this.#policy).some(
        (item) => item.occurrenceId === job.occurrenceId && item.scheduledAt === job.scheduledAt,
      )
    );
  }

  /** The intake path calls this only for messages it did not admit as ordinary work. */
  async observe(message: Message) {
    const destinationId = message.channelId;
    const plan = this.#plans()[destinationId];
    if (!plan || !this.#live(destinationId) || !ambient(message, this.#client.user.id)) return;
    const policy = this.#policy(destinationId);
    const [job] = deferHelp(
      {
        destinationId,
        speakerId: message.author.id,
        sourceId: message.id,
        at: message.createdTimestamp,
      },
      plan,
      policy,
    );
    if (!job || this.#now() >= job.expiresAt) return;
    const result = await Result.tryPromise(async () => {
      if ((await this.#ledger.renew()) && (await budget(this.#ledger, job, policy, this.#now())))
        await this.#storage()?.schedule(job);
    });
    if (Result.isError(result)) console.warn("Proactive observation unavailable");
  }

  /** The normal recovery heartbeat also picks up occurrences enqueued by Eve. */
  async sweep() {
    if (this.#busy || this.#now() < this.#next || !Object.keys(this.#plans()).length) return;
    this.#busy = true;
    this.#next = this.#now() + 10_000;
    const result = await Result.tryPromise(async () => {
      const store = this.#storage();
      if (!store || !(await this.#ledger.renew())) return;
      const pending = await store.due(this.#now());
      for (const job of pending) {
        if (!(await this.#ledger.renew())) break;
        const claim = await store.claim(job, this.#now());
        if (claim) await this.#run(store, claim);
      }
    });
    this.#busy = false;
    if (Result.isError(result)) console.warn("Routine recovery deferred");
  }

  async #run(store: RoutineStore, job: Claim) {
    const policy = this.#policy(job.destinationId);
    if (!this.#current(job)) return store.advance(job, "cancelled", this.#now(), "policy changed");
    if (!(await budget(this.#ledger, job, policy, this.#now())))
      return store.advance(job, "skipped", this.#now(), "participation limit");
    if (!(await store.advance(job, "investigating", this.#now()))) return false;
    const room = await destination(this.#client, job);
    if (room === "unavailable")
      return store.advance(job, "cancelled", this.#now(), "access revoked");
    const evidence = await investigate(room, job, this.#now(), this.#client.user.id);
    if (!evidence) return store.advance(job, "skipped", this.#now(), "no longer needed");
    if (!this.#current(job)) return store.advance(job, "cancelled", this.#now(), "policy changed");
    const content = await prepare(job, evidence, policy, this.#model);
    if (!content) return store.advance(job, "skipped", this.#now(), "no useful reply");
    if (!(await store.advance(job, "prepared", this.#now()))) return false;
    return this.#submit(store, job, evidence, content);
  }

  async #submit(store: RoutineStore, job: Claim, evidence: string, content: string) {
    if (!this.#current(job)) return store.advance(job, "cancelled", this.#now(), "policy changed");
    const room = await destination(this.#client, job);
    if (room === "unavailable" || !(await this.#ledger.renew()))
      return store.advance(job, "cancelled", this.#now(), "access revoked");
    if ((await investigate(room, job, this.#now(), this.#client.user.id)) !== evidence)
      return store.advance(job, "skipped", this.#now(), "evidence changed");
    if (!this.#current(job)) return store.advance(job, "cancelled", this.#now(), "policy changed");
    if (!(await budget(this.#ledger, job, this.#policy(job.destinationId), this.#now(), true)))
      return store.advance(job, "skipped", this.#now(), "participation limit");
    if (!(await store.advance(job, "submitted", this.#now()))) return false;
    // A person can answer while the writer waits for the budget and the SQL commit.
    if (
      job.sourceId &&
      (await investigate(room, job, this.#now(), this.#client.user.id)) !== evidence
    )
      return store.advance(job, "cancelled", this.#now(), "evidence changed during submission");
    if (!(await this.#ledger.renew()) || !this.#current(job))
      return store.advance(job, "cancelled", this.#now(), "authorization lost");
    const nonce = createHash("sha256").update(job.occurrenceId).digest("hex").slice(0, 24);
    const payload = paint(content, job.sourceId ?? nonce, !!job.sourceId);
    const posted = await Result.tryPromise(() => room.send(payload));
    if (
      Result.isError(posted) ||
      posted.value.channelId !== job.destinationId ||
      !discordId.safeParse(posted.value.id).success
    )
      return store.advance(job, "unknown", this.#now(), "acknowledgement lost");
    return store.advance(job, "completed", this.#now(), posted.value.id);
  }
}
