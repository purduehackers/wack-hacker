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

import { guildId, organizerAudience, organizerRole } from "../shared/access.ts";
import { database } from "../shared/database.ts";
import { includesChannel } from "../shared/discord-ids.ts";
import { channelPolicy, discordId, type ChannelPolicy } from "../shared/policy.ts";
import { routineLeaseMs, RoutineStore, type Claim } from "../shared/routine-store.ts";
import {
  authorized,
  deferHelp,
  localDay,
  quietMs,
  plans,
  scheduled,
  triggerKey,
  triggered,
  type Occurrence,
} from "../shared/routines.ts";
import { auditEvent, checkedNight } from "./event-audit.ts";
import type { Ledger } from "./ledger.ts";
import { paint } from "./paint.ts";
import { assistance, scheduledText, social } from "./route.ts";
import type { Settings } from "./settings.ts";
import { ambientCandidate, calendarQuestion, currentSignal, type Evidence } from "./signals.ts";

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
interface Options {
  now?: () => number;
  policy?: (parent: string) => ChannelPolicy;
  plans?: () => ReturnType<typeof plans>;
  store?: RoutineStore;
  model?: LanguageModel;
  signal?: typeof currentSignal;
  audit?: typeof auditEvent;
}

const nightQuestion =
  /^(?:when|where|what (?:time|room|day)) (?:is |does )?(?:the )?(?:next |this )?hack\s*night(?: (?:start|happen))?\s*\??$/iu;
function ambient(message: Message, bot: string) {
  const prompt = message.content.trim();
  return ambientCandidate(message, bot) && prompt.length >= 12 && social(prompt).kind === "decide";
}

/** One fenced compare-and-set covers the channel's daily count and cooldown across all routines. */
export async function budget(
  ledger: Ledger,
  job: Pick<Occurrence, "destinationId"> & Partial<Pick<Occurrence, "occurrenceId">>,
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
  if (job.occurrenceId && !sameDay && spent.includes(job.occurrenceId)) return false;
  const today = sameDay ? spent : [];
  const already = job.occurrenceId && today.includes(job.occurrenceId);
  if (!already && today.length >= policy.dailyBudget) return false;
  if (spent.length && spent.at(-1) !== job.occurrenceId && now - at < policy.cooldownSeconds * 1000)
    return false;
  if (!reserve) return true;
  if (!job.occurrenceId) return false;
  const ids = today.filter((id) => id !== job.occurrenceId);
  ids.push(job.occurrenceId);
  return ledger.cas(
    key,
    before,
    JSON.stringify({ at: now, spent: ids }),
    Math.max(172_800, policy.cooldownSeconds),
  );
}

async function destination(
  client: Client<true>,
  job: Pick<Occurrence, "destinationId" | "speakerId">,
  internal: boolean,
) {
  const result = await Result.tryPromise(async () => {
    const room = await client.channels.fetch(job.destinationId, { force: true });
    if (
      room?.id !== job.destinationId ||
      room.type !== ChannelType.GuildText ||
      room.guildId !== guildId
    )
      return "unavailable" as const;
    const directory = await room.guild.roles.fetch();
    const bot = await room.guild.members.fetch({ user: client.user.id, force: true });
    const canView = PermissionFlagsBits.ViewChannel;
    if (
      bot.id !== client.user.id ||
      !room.permissionsFor(bot).has(permissions) ||
      room.permissionsFor(room.guild.roles.everyone).has(canView) === internal
    )
      return "unavailable" as const;
    if (internal) {
      const rules = room.permissionOverwrites.cache.map((entry) => ({
        id: entry.id,
        type: entry.type,
        allow: entry.allow.bitfield,
        deny: entry.deny.bitfield,
      }));
      const guildRoles = directory.map((role) => ({
        id: role.id,
        permissions: role.permissions.bitfield,
        ...(role.tags?.botId && { tags: { bot_id: role.tags.botId } }),
      }));
      if (!organizerAudience(rules, guildRoles, bot.id, room.id)) return "unavailable" as const;
    }
    if (job.speakerId) {
      const author = await room.guild.members.fetch({ user: job.speakerId, force: true });
      if (
        author.id !== job.speakerId ||
        author.pending ||
        author.user?.bot ||
        !room.permissionsFor(author).has(canView) ||
        (internal && !author.roles.cache.has(organizerRole))
      )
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
async function investigate(
  room: TextChannel,
  job: Occurrence,
  now: number,
  bot: string,
  optOuts: readonly string[],
) {
  const result = await Result.tryPromise(() =>
    room.messages.fetch({ limit: job.sourceId ? 12 : 50, cache: false }),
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
    const speakers = new Map([[latest.author.id, "asker"]]);
    const discussion = [...recent.values()]
      .slice(1)
      .filter(
        (m) =>
          m.channelId === room.id &&
          m.createdTimestamp >= now - hour / 2 &&
          !optOuts.includes(m.author.id) &&
          ambientCandidate(m, bot),
      )
      .reverse()
      .map((m) => {
        const speaker = speakers.get(m.author.id) ?? "peer " + speakers.size;
        speakers.set(m.author.id, speaker);
        return { speaker, quote: m.content.slice(0, 300) };
      });
    return { text: latest.content.trim(), discussion: JSON.stringify(discussion) };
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

/** The store quarantines unknown submissions so another gateway cannot repeat them. */
export class Initiative {
  readonly #client: Client<true>;
  readonly #config: Settings;
  readonly #ledger: Ledger;
  readonly #policy: (parent: string) => ChannelPolicy;
  readonly #plans: () => ReturnType<typeof plans>;
  readonly #now: () => number;
  readonly #model: LanguageModel | undefined;
  readonly #signal: typeof currentSignal;
  readonly #audit: typeof auditEvent;
  #store: RoutineStore | undefined;
  #next = 0;
  #busy = false;
  #nextAudit = 0;
  #notified = false;

  constructor(client: Client<true>, config: Settings, ledger: Ledger, options: Options = {}) {
    this.#client = client;
    this.#config = config;
    this.#ledger = ledger;
    this.#policy = options.policy ?? channelPolicy;
    this.#plans = options.plans ?? plans;
    this.#now = options.now ?? Date.now;
    this.#store = options.store;
    this.#model = options.model;
    this.#signal = options.signal ?? currentSignal;
    this.#audit = options.audit ?? auditEvent;
  }

  #storage() {
    if (!this.#store) {
      const db = database();
      if (db) this.#store = new RoutineStore(db, this.#config.DISCORD_BOT_CLIENT_ID);
    }
    return this.#store;
  }

  #live(parent: string) {
    return (
      includesChannel(this.#config.DISCORD_CHANNEL_IDS, parent) &&
      this.#config.ORGANIZER_CHANNEL_IDS.includes(parent) ===
        (this.#policy(parent).environment === "organizer") &&
      this.#client.user.id === this.#config.DISCORD_BOT_CLIENT_ID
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
      !!triggerKey(job) ||
      scheduled(now, config, this.#policy).some(
        (item) => item.occurrenceId === job.occurrenceId && item.scheduledAt === job.scheduledAt,
      )
    );
  }

  /** A provider change is a wake-up signal. Only freshly fetched, matching records supply evidence. */
  providerEvent() {
    this.#notified = true;
    return this.sweep();
  }

  async #checkProviders(store: RoutineStore) {
    const now = this.#now();
    const notified = this.#notified;
    if (!notified && now < this.#nextAudit) return;
    this.#notified = false;
    this.#nextAudit = now + 300_000;
    for (const destinationId of Object.keys(this.#plans()))
      await this.#probe(store, destinationId, notified);
  }

  async #probe(store: RoutineStore, destinationId: string, notified: boolean, source?: Message) {
    const config = this.#plans()[destinationId];
    if (!config?.routines.includes("provider-event") || !this.#live(destinationId)) return;
    const now = this.#now();
    if (
      source &&
      (config.optOuts.includes(source.author.id) ||
        now < source.createdTimestamp ||
        now >= source.createdTimestamp + quietMs)
    )
      return;
    const policy = this.#policy(destinationId);
    if (
      policy.environment !== "organizer" ||
      policy.initiative !== "assist" ||
      !policy.capabilities.includes("organization.draft") ||
      !policy.capabilities.includes("organization.read") ||
      !policy.capabilities.includes("public.read") ||
      !policy.capabilities.includes("public.create") ||
      !(await budget(this.#ledger, { destinationId }, policy, now)) ||
      !(await this.#ledger.renew()) ||
      !(await store.providerCheck(destinationId, now, notified))
    )
      return;
    const room = await destination(
      this.#client,
      { destinationId, speakerId: source?.author.id },
      true,
    );
    if (room === "unavailable") return;
    const event = await this.#audit(room, now);
    if (!event) return;
    const job = triggered(
      "provider-event",
      {
        destinationId,
        key: event.key,
        scheduledAt: (source?.createdTimestamp ?? now) + quietMs,
        ...(source && { sourceId: source.id }),
      },
      config,
      policy,
    );
    if (job && (await this.#ledger.renew())) await store.schedule(job);
  }

  async #evidence(room: TextChannel, job: Claim, calendar = false): Promise<Evidence> {
    if (triggerKey(job)) {
      const signal = await this.#signal(
        room,
        { ...job, optOuts: this.#plans()[job.destinationId]?.optOuts ?? [] },
        this.#now(),
        this.#client.user.id,
        this.#audit,
      );
      if (!signal.prompt || job.routineId !== "reminder" || !/\bhack\s*night\b/iu.test(signal.text))
        return signal;
      const research = await checkedNight(room, this.#now());
      return research ? { ...signal, research } : { text: "", channel: room.id };
    }
    const found = await investigate(
      room,
      job,
      this.#now(),
      this.#client.user.id,
      this.#plans()[job.destinationId]?.optOuts ?? [],
    );
    const { text, discussion } = found instanceof Object ? found : { text: found, discussion: "" };
    if (text && job.routineId === "unanswered-help" && (calendar || nightQuestion.test(text))) {
      const research = await checkedNight(room, this.#now());
      return research
        ? { text, channel: room.id, research, discussion }
        : { text: "", channel: room.id };
    }
    return { text, channel: room.id, discussion };
  }

  /** The intake path calls this only for messages it did not admit as ordinary work. */
  async observe(message: Message) {
    const destinationId = message.channelId;
    const plan = this.#plans()[destinationId];
    if (!plan || !this.#live(destinationId)) return;
    if (
      plan.routines.includes("provider-event") &&
      calendarQuestion(message, this.#client.user.id)
    ) {
      const observed = await Result.tryPromise(async () => {
        const store = this.#storage();
        if (store) await this.#probe(store, destinationId, true, message);
      });
      if (Result.isError(observed)) console.warn("Calendar observation unavailable");
      return;
    }
    if (!ambient(message, this.#client.user.id)) return;
    const policy = this.#policy(destinationId);
    if (
      policy.initiative === "suggest" &&
      !/\b(?:help|stuck|fails?|failing|errors?|broken|debug|trouble)\b/iu.test(message.content)
    )
      return;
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
      await this.#checkProviders(store);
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
    const room = await destination(this.#client, job, policy.environment === "organizer");
    if (room === "unavailable")
      return store.advance(job, "cancelled", this.#now(), "access revoked");
    const evidence = await this.#evidence(room, job);
    if (!evidence.text) return store.advance(job, "skipped", this.#now(), "no longer needed");
    if (!this.#current(job)) return store.advance(job, "cancelled", this.#now(), "policy changed");
    let content = evidence.research ?? evidence.text;
    if (evidence.prompt && job.routineId === "reminder" && policy.environment === "organizer")
      content = await scheduledText(evidence.text, job.scheduledAt, this.#model, evidence.research);
    if (job.routineId === "unanswered-help" && !evidence.research) {
      const prepared =
        policy.initiative === "suggest"
          ? offer
          : await assistance(
              evidence.text,
              evidence.discussion ?? "",
              policy.environment === "organizer",
              this.#model,
            );
      if (prepared instanceof Object) {
        content = (await checkedNight(room, this.#now())) ?? "";
        evidence.research = content;
      } else content = prepared;
    }
    if (!content) return store.advance(job, "skipped", this.#now(), "no useful reply");
    if (!(await store.advance(job, "prepared", this.#now()))) return false;
    return this.#submit(store, job, evidence, content);
  }

  async #submit(store: RoutineStore, job: Claim, evidence: Evidence, content: string) {
    if (!this.#current(job)) return store.advance(job, "cancelled", this.#now(), "policy changed");
    const internal = this.#policy(job.destinationId).environment === "organizer";
    const room = await destination(this.#client, job, internal);
    if (room === "unavailable" || !(await this.#ledger.renew()))
      return store.advance(job, "cancelled", this.#now(), "access revoked");
    const fresh = await this.#evidence(room, job, !!evidence.research);
    if (
      fresh.discussion !== evidence.discussion ||
      fresh.research !== evidence.research ||
      fresh.prompt !== evidence.prompt ||
      fresh.text !== evidence.text ||
      fresh.channel !== evidence.channel
    )
      return store.advance(job, "skipped", this.#now(), "evidence changed");
    if (!this.#current(job)) return store.advance(job, "cancelled", this.#now(), "policy changed");
    if (!(await budget(this.#ledger, job, this.#policy(job.destinationId), this.#now(), true)))
      return store.advance(job, "skipped", this.#now(), "participation limit");
    const submittedAt = this.#now();
    if (!(await store.advance(job, "submitted", submittedAt))) return false;
    // A person can answer while the writer waits for the budget and the SQL commit.
    const checked = await Result.tryPromise(() => this.#delivery(job, evidence, room, internal));
    if (Result.isError(checked) || !checked.value)
      return store.advance(job, "cancelled", this.#now(), "evidence changed during submission");
    const target = checked.value;
    if (
      !(await this.#ledger.renew()) ||
      !this.#current(job) ||
      this.#now() < submittedAt ||
      this.#now() >= submittedAt + routineLeaseMs
    )
      return store.advance(job, "cancelled", this.#now(), "authorization lost");
    const nonce = createHash("sha256").update(job.occurrenceId).digest("hex").slice(0, 24);
    const payload = paint(content, job.sourceId ?? nonce, !!job.sourceId);
    const posted = await Result.tryPromise(() => target.send(payload));
    if (
      Result.isError(posted) ||
      posted.value.channelId !== evidence.channel ||
      !discordId.safeParse(posted.value.id).success
    )
      return store.advance(job, "unknown", this.#now(), "acknowledgement lost");
    return store.advance(job, "completed", this.#now(), posted.value.id);
  }

  async #delivery(job: Claim, evidence: Evidence, room: TextChannel, internal: boolean) {
    const parent = triggerKey(job) ? await destination(this.#client, job, internal) : room;
    if (parent === "unavailable") return false;
    const current = await this.#evidence(parent, job, !!evidence.research);
    if (
      current.discussion !== evidence.discussion ||
      current.research !== evidence.research ||
      current.prompt !== evidence.prompt ||
      current.text !== evidence.text ||
      current.channel !== evidence.channel
    )
      return false;
    if (current.channel === parent.id) return parent;
    if (job.routineId !== "commitment-due" || !job.speakerId) return false;
    const fetched = await Result.tryPromise(() =>
      this.#client.channels.fetch(current.channel, { force: true }),
    );
    if (Result.isError(fetched)) return false;
    const thread = fetched.value;
    if (
      thread?.type !== ChannelType.PublicThread ||
      thread.archived ||
      thread.locked ||
      thread.parentId !== parent.id ||
      thread.guildId !== guildId ||
      thread.id !== current.channel ||
      !thread
        .permissionsFor(this.#client.user)
        ?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessagesInThreads]) ||
      !thread.permissionsFor(job.speakerId)?.has(PermissionFlagsBits.ViewChannel)
    )
      return false;
    return thread;
  }
}
