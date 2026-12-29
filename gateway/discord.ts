/** @fileoverview One daemon owns Discord. Only the requester controls a live Eve turn. */

import type { LanguageModel } from "ai";
import { Result } from "better-result";
import {
  DiscordAPIError,
  PermissionFlagsBits,
  ChannelType,
  type APIEmbed,
  type ButtonInteraction,
  type Client,
  type Message,
} from "discord.js";

import { sourceCheck } from "../agent/lib/memory/discord.ts";
import { recall, stillVisible } from "../agent/lib/memory/recall.ts";
import {
  capabilities,
  discordAuth,
  discordRead,
  organizerRole,
  recheckAudience,
  recheckCapability,
} from "../shared/access.ts";
import { deliveryFiles } from "../shared/artifacts.ts";
import { access } from "../shared/discord-access.ts";
import { includesChannel } from "../shared/discord-ids.ts";
import { renderEmbedsSchema } from "../shared/embeds.ts";
import { recheckHistory } from "../shared/history.ts";
import type { MemoryHit } from "../shared/memory.ts";
import { retryable } from "../shared/nonce.ts";
import { channelPolicy, organizerDestination, publicProjectReview } from "../shared/policy.ts";
import type { Subject } from "../shared/wire.ts";
import { conversation, originOf } from "./context.ts";
import { auditCommand, control, status } from "./controls.ts";
import { modes } from "./features.ts";
import { Initiative } from "./initiative.ts";
import { Intake, loadRequest, type RequestData } from "./intake.ts";
import { Interactions } from "./interactions.ts";
import type { Ledger, Outcome } from "./ledger.ts";
import { paint } from "./paint.ts";
import { deliverQuestion, questionReply, submitQuestion } from "./question.ts";
import { Relationships, type Branch } from "./relationships.ts";
import { inlineRequested, route, social, needsWork, workContext, type Decision } from "./route.ts";
import type { Settings } from "./settings.ts";
import {
  advance,
  before,
  command,
  contact,
  decode,
  latest,
  pin,
  remember,
  type Work,
  type Received,
  type Ready,
  type Running,
  type Final,
} from "./work.ts";

const separate = /^(?:new (?:task|request)|independently|also |another |separate(?:ly)?\b)/iu;
const retention =
  /^(?:please )?(?:remember (?:that |this |my |our )|save (?:this|that) (?:decision|preference)|(?:review|list|show|dispute|resolve|revoke|forget) (?:the |that |this )?(?:pending |verified |disputed )?(?:memories|memory|proposal)\b)/iu;

function references(hits: MemoryHit[]) {
  return hits.map(({ id, revision }) => ({ id, revision }));
}

function unavailable(cause: unknown) {
  return cause instanceof DiscordAPIError && (cause.status === 403 || cause.status === 404);
}

function answer(job: Received, text: string, question = false): Final {
  const { parent, owner, channel, at, source, branch } = job;
  return {
    parent,
    owner,
    channel,
    at,
    source,
    branch,
    phase: "paint",
    organizer: false,
    thread: channel,
    text,
    question,
  };
}

/** Bind a thread to the original message, including when a create acknowledgement was lost. */
async function promote(message: Message<true>, name: string) {
  if (message.channel.isThread()) return message.channel;
  if (message.hasThread && message.thread) return message.thread;
  const created = await Result.tryPromise(() => message.startThread({ name }));
  if (Result.isOk(created)) return created.value;
  const existing = await Result.tryPromise(() =>
    message.guild.channels.fetch(message.id, { force: true }),
  );
  if (
    Result.isOk(existing) &&
    existing.value?.type === ChannelType.PublicThread &&
    existing.value.parentId === message.channelId &&
    existing.value.id === message.id
  )
    return existing.value;
  return message.channel;
}

/** Resolve speaker and audience from the current Discord event. */
export class Discord {
  readonly #client: Client<true>;
  readonly #config: Settings;
  readonly #ledger: Ledger;
  readonly #model: LanguageModel | undefined;
  readonly #paths: Relationships;
  readonly #intake: Intake;
  readonly #initiative: Initiative;
  readonly #interactions: Interactions;
  readonly #changing = new Set<string>();
  readonly #busy = new Set<string>();
  readonly #operations = new Set<Promise<unknown>>();
  readonly #typing = new Map<string, { channel: string; at: number }>();

  constructor(client: Client<true>, config: Settings, ledger: Ledger, model?: LanguageModel) {
    this.#client = client;
    this.#config = config;
    this.#ledger = ledger;
    this.#model = model;
    this.#paths = new Relationships(ledger);
    this.#intake = new Intake(config, this.#paths);
    this.#initiative = new Initiative(client, config, ledger);
    this.#interactions = new Interactions(client, config, ledger);
  }

  async interact(button: ButtonInteraction) {
    await this.#interactions.receive(button);
  }

  async providerEvent() {
    await this.#initiative.providerEvent();
  }

  async receive(message: Message) {
    const reply = await questionReply(message, this.#config, this.#ledger);
    const job =
      reply === "ordinary"
        ? await this.#intake.receive(message, (item) => this.#initiative.observe(item))
        : reply;
    if (job === "ignore") return false;
    if (job.channel !== job.parent && job.control)
      pin(
        job,
        (await this.#pending()).map((entry) => entry.job),
      );
    const raw = JSON.stringify(job);
    if (!(await this.#ledger.admit(job.source, raw, job.fragments))) return false;
    await this.#handle(job, raw);
    return true;
  }

  async #pending() {
    const records = [];
    for (const [id, raw] of await this.#ledger.entries()) {
      const parsed = decode(raw);
      if (parsed.success && parsed.data.source === id) records.push({ job: parsed.data, raw });
    }
    return records;
  }

  async #track(operation: Promise<unknown>) {
    this.#operations.add(operation);
    const result = await Result.tryPromise(() => operation);
    this.#operations.delete(operation);
    if (Result.isError(result)) console.warn("Discord background operation deferred");
  }

  /** A handler can start a typing pulse during shutdown. */
  async drain() {
    while (this.#operations.size) await Promise.allSettled(this.#operations);
  }

  /** The same loop repairs lost admissions and picks up live work after a deployment. */
  async sweep() {
    void this.#track(this.#initiative.sweep());
    const pending = await this.#pending();
    for (const { job, raw } of pending) void this.#track(this.#handle(job, raw));
    return pending.length > 0;
  }

  async #handle(job: Work, raw: string) {
    if (this.#busy.has(job.source)) return;
    this.#busy.add(job.source);
    const result = await Result.tryPromise(() => this.#step(job, raw));
    this.#busy.delete(job.source);
    if (Result.isError(result)) console.warn("Discord operation deferred");
  }

  #flags(parent: string) {
    return modes(this.#config.WACK_CONVERSATION, parent);
  }

  /** Intake has already verified the speaker in this thread. A peer needs a live owner check. */
  async #statusAccess(
    speaker: Subject,
    task: Pick<Ready, "parent" | "thread" | "owner" | "organizer">,
  ) {
    if (speaker.owner === task.owner) return !task.organizer || speaker.organizer;
    const allowed = await this.#allowed(task);
    return Result.isOk(allowed) && allowed.value;
  }

  async #status(job: Received, data: RequestData, live?: Running | Ready, competing = false) {
    const { text } = data;
    const task = live ?? (await latest(this.#ledger, job.channel)).task;
    if (
      !task ||
      task.thread !== job.channel ||
      task.parent !== job.parent ||
      !before(task.source, job.source)
    )
      return answer(
        job,
        /email|sent|send/iu.test(text)
          ? "I can't confirm it was sent."
          : "I can't verify a task here.",
      );
    const speaker = this.#subject(job, data);
    if (!(await this.#statusAccess(speaker, task)))
      return answer(job, "I can't verify a task here.");
    const progress =
      this.#flags(job.parent).milestones === "live" && "progress" in task
        ? task.progress
        : undefined;
    const viewer = job.owner === task.owner ? "requester" : "public";
    const snapshot = { ...task, done: !live, progress };
    const command = auditCommand(speaker, task, text, job.reference);
    if (command && !competing && (!task.branch || !job.branch || job.branch === task.branch)) {
      const result = await contact(this.#config, command);
      const receipt = Result.isOk(result) && result.value.data;
      if (receipt && receipt.kind === "audit")
        return {
          ...answer(job, status(snapshot, viewer, text, receipt)),
          ...speaker,
          audit: true as const,
        };
    }
    return answer(job, status(snapshot, viewer, text));
  }

  async #change(job: Received, data: RequestData, stop: boolean, live?: Running) {
    const target = job.target;
    if (live && job.owner !== live.owner) {
      const suggestion = data.inputs[0];
      if (!stop && suggestion && job.branch && this.#flags(job.parent).context === "live")
        await this.#paths.record(suggestion, job.branch, { suggestion: true });
      return answer(
        job,
        stop
          ? "Only the requester can stop this task."
          : "I'll leave that as a suggestion. The requester can confirm the change.",
      );
    }
    if (
      !target ||
      !live ||
      live.source !== target.source ||
      (target.turn && live.turn !== target.turn) ||
      live.session !== target.session
    )
      return answer(job, "I couldn't identify the original running turn. I left the task alone.");
    const allowed = await this.#allowed(live);
    if (Result.isError(allowed) || !allowed.value)
      return answer(job, "I can't verify access to this task.");
    if (!stop && (live.progress?.blocked || data.files.length || data.text.length > 2000))
      return answer(
        job,
        "I can't apply that change to this task. Check the current request first.",
      );
    if (this.#changing.has(live.source)) return "retry" as const;
    this.#changing.add(live.source);
    const result = await Result.tryPromise(() =>
      this.#mutate(job, data.text, live, stop, target.revision),
    );
    this.#changing.delete(live.source);
    return Result.isOk(result) ? result.value : ("retry" as const);
  }

  /** A start receipt has a session ID. A control must also obtain the turn bound to that source. */
  async #target(live: Running) {
    if (live.turn) return command(live, true);
    const read = command(live);
    const result = await contact(this.#config, read);
    if (Result.isError(result) || !result.value.success) return read;
    const next = advance(live, result.value.data);
    return next.phase === "running" ? command(next, true) : read;
  }

  async #mutate(job: Received, text: string, live: Running, stop: boolean, revision: number) {
    const op = await this.#target(live);
    if (op.action !== "stop" || !(await this.#ledger.renew())) return "retry" as const;
    const result = await contact(
      this.#config,
      stop
        ? op
        : {
            ...op,
            action: "amend",
            actor: job.owner,
            correction: job.source,
            revision,
            text,
          },
    );
    if (Result.isError(result) || !result.value.success) return "retry" as const;
    const receipt = result.value.data;
    if (stop) {
      const accepted =
        receipt.kind === "pending" && receipt.turn === op.turn && receipt.session === live.session;
      if (accepted && receipt.progress?.phase === "cancellation-requested") {
        const row = (await this.#pending()).find((entry) => entry.job.source === live.source);
        if (row?.job.phase === "running" && row.job.turn === op.turn)
          await this.#ledger.replace(
            live.source,
            row.raw,
            JSON.stringify(advance(row.job, receipt)),
          );
      }
      return answer(job, accepted ? "I requested a stop." : "I couldn't confirm a stop.");
    }
    if (receipt.kind !== "amended" || receipt.revision !== revision + 1)
      return answer(job, "I couldn't apply that change to the original task.");
    const row = (await this.#pending()).find((item) => item.job.source === live.source);
    if (
      row?.job.phase === "running" &&
      row.job.turn === live.turn &&
      (row.job.accepted ?? 0) < receipt.revision
    )
      await this.#ledger.replace(
        live.source,
        row.raw,
        JSON.stringify({ ...row.job, accepted: receipt.revision }),
      );
    return answer(job, "I saved that change for the next step.");
  }

  async #record(job: Received, data: RequestData) {
    let branch: Branch | undefined;
    if (job.branch && this.#flags(job.parent).context === "live") {
      for (const item of data.inputs) {
        branch = await this.#paths.record(item, job.branch);
        if (!branch) break;
      }
    }
    return branch;
  }

  async #redirect(job: Received, thread: string) {
    const allowed = await this.#allowed({ ...job, thread, organizer: false });
    return Result.isOk(allowed) && allowed.value
      ? answer(job, "Let's keep this in <#" + thread + ">.")
      : ("ignore" as const);
  }

  #subject(job: Received, data: RequestData, thread = job.channel): Subject {
    const { parent, source, owner } = job;
    const organizer =
      organizerDestination(parent, this.#config) &&
      data.member.roles.cache.has(organizerRole) &&
      (!this.#config.DISCORD_CHANNEL_IDS.includes("*") ||
        !data.home
          .permissionsFor(data.home.guild.roles.everyone)
          .has(PermissionFlagsBits.ViewChannel));
    return { parent, source, owner, organizer, thread };
  }

  async #knowledge(subject: Subject, text: string): Promise<MemoryHit[]> {
    if (
      this.#flags(subject.parent).context !== "live" ||
      retention.test(text) ||
      channelPolicy(subject.parent, this.#config).memory === "ephemeral" ||
      social(text).kind !== "decide"
    )
      return [];
    const result = await Result.tryPromise(() =>
      recall(subject, text, sourceCheck(this.#client, subject)),
    );
    return Result.isOk(result) ? result.value : [];
  }

  async #decide(
    job: Received,
    data: RequestData,
    branch: Branch | undefined,
    knowledge: MemoryHit[],
    active?: Running,
  ): Promise<Decision> {
    const flags = this.#flags(job.parent);
    const inThread = job.channel !== job.parent;
    if (retention.test(data.text)) {
      if (channelPolicy(job.parent, this.#config).memory === "ephemeral")
        return {
          kind: "reply",
          text: "I can follow along here, but this channel doesn't save long-term memories.",
        };
      return { kind: "work", title: "Review a memory" };
    }
    if (!data.files.length) {
      const local = social(data.text);
      if (local.kind === "reply" || local.kind === "silent" || local.kind === "react") return local;
      if (flags.inline !== "live") {
        if (local.kind !== "decide") return local;
        if (!inThread && !needsWork(data.text)) return { kind: "silent" };
      }
    }
    if (data.files.length || flags.inline !== "live" || (active && separate.test(data.text)))
      return {
        kind: "work",
        title: data.files.length ? "Review attachments" : "Project discussion",
      };
    return this.#inline(job, data, branch, knowledge, active);
  }

  async #inline(
    job: Received,
    data: RequestData,
    branch: Branch | undefined,
    knowledge: MemoryHit[],
    active?: Running,
  ) {
    const inThread = job.channel !== job.parent;
    const started = Date.now();
    const context =
      branch && (!inThread || active || inlineRequested(data.text))
        ? await conversation(this.#client, job, branch.refs, data)
        : "";
    const origin = originOf(data);
    const subject = this.#subject(job, data);
    const grants = capabilities(discordAuth(subject));
    const current = workContext(active, subject);
    const decision = await route(data.text, this.#model, {
      origin,
      environment: { capabilities: grants, knowledge, ...current },
      context,
      speaker: job.owner,
      thread: inThread && !active,
      social: this.#flags(job.parent).social === "live",
      onUsage: ({ input, output }) => console.info("Discord router tokens", { input, output }),
      onFallback: (reason) => console.warn("Discord router fallback", { reason }),
    });
    console.info("Discord decision", {
      trigger: origin.trigger,
      room: origin.room,
      history: context ? "quotes" : "none",
      outcome: decision.kind,
      ms: Date.now() - started,
    });
    return decision;
  }

  async #work(
    job: Received,
    data: RequestData,
    title: string,
    branch?: Branch,
    knowledge?: MemoryHit[],
  ) {
    const { parent, source, channel, owner, at, reference, fragments, implicit } = job;
    const request = {
      parent,
      source,
      channel,
      owner,
      at,
      reference,
      fragments,
      implicit,
      branch: job.branch,
      phase: "ready" as const,
      objective: title,
    };
    const subject = this.#subject(job, data);
    if (job.channel !== parent)
      return {
        ...request,
        ...subject,
        memory: references(knowledge ?? (await this.#knowledge(subject, data.text))),
      };
    if (inlineRequested(data.text))
      return answer(
        job,
        "I need a thread for that. Start one on your message and mention me there.",
      );
    if (branch) {
      const winner = await this.#paths.reserve(parent, branch.id, source);
      if (winner !== source) return "retry" as const;
    }
    const audience = await this.#audience(subject);
    if (audience === "retry") return "retry" as const;
    if (audience === "denied") {
      if (branch) await this.#paths.release(parent, branch.id, source);
      return "ignore" as const;
    }
    if (!(await this.#ledger.renew())) return "retry" as const;
    const thread = await promote(data.message, title);
    if (
      thread.type !== ChannelType.PublicThread ||
      thread.parentId !== parent ||
      thread.id !== source
    ) {
      if (branch) await this.#paths.release(parent, branch.id, source);
      return answer(
        job,
        "I couldn't open a thread. Start one on your message and mention me there.",
      );
    }
    if (branch && !(await this.#paths.promote(parent, branch.id, source, thread.id)))
      return "retry" as const;
    const destination = { ...subject, thread: thread.id };
    return {
      ...request,
      ...destination,
      memory: references(await this.#knowledge(destination, data.text)),
    };
  }

  async #prepare(job: Received) {
    const loaded = await loadRequest(this.#client, job);
    if (Result.isError(loaded))
      return unavailable(loaded.error.cause) ? ("ignore" as const) : ("retry" as const);
    const data = loaded.value;
    if (data === "ignore") return data;
    if (job.answerTo) return submitQuestion(this.#ledger, this.#config, job, data);
    const { text } = data;
    const action = control(text);
    const flags = this.#flags(job.parent);
    if (action !== "other" && flags.followups !== "live") return "ignore" as const;
    const response = social(text);
    if (flags.inline === "live" && response.kind !== "silent" && response.kind !== "react")
      void this.#track(this.#indicate(job));
    if (action === "protected")
      return answer(job, "That can't authorize or retry an action. I left the task alone.");
    if (job.ambiguous)
      return answer(job, "Which conversation do you mean? Reply to the message I should use.");
    const pending = await this.#pending();
    if (!pending.some((entry) => entry.job.source === job.source)) return "retry" as const;
    const records = pending
      .map((entry) => entry.job)
      .filter((item) => before(item.source, job.source));
    const live = records.find(
      (item): item is Running => item.phase === "running" && item.thread === job.channel,
    );
    const queued = records.find(
      (item): item is Ready => item.phase === "ready" && item.thread === job.channel,
    );
    if (action === "status") {
      const target = live ?? queued;
      const competing = records.some(
        (item) =>
          item !== target &&
          (item.phase === "received"
            ? item.channel === job.channel
            : item.thread === job.channel && !!item.objective),
      );
      return this.#status(job, data, target, competing);
    }
    if (action === "stop") return this.#change(job, data, true, live);
    if (action === "amend" && job.channel !== job.parent)
      return this.#change(job, data, false, live);
    if (
      job.branch &&
      records.some(
        (item) =>
          item.branch === job.branch && (item.phase === "received" || item.phase === "paint"),
      )
    )
      return "retry" as const;
    if (text.length > 6000)
      return answer(job, "That request is too long. Send up to 6,000 characters at a time.");
    return this.#respond(job, data, live);
  }

  async #respond(job: Received, data: RequestData, live?: Running) {
    const flags = this.#flags(job.parent);
    const { text, message } = data;
    const subject = this.#subject(job, data);
    const [branch, knowledge] = await Promise.all([
      this.#record(job, data),
      this.#knowledge(subject, text),
    ]);
    if (job.branch && flags.context === "live" && !branch) return "retry" as const;
    if (branch?.reservation === job.source && flags.threading === "live")
      return this.#work(job, data, "Project discussion", branch);
    if (branch?.thread && job.channel === job.parent) {
      return this.#redirect(job, branch.thread);
    }
    const decision = await this.#decide(job, data, branch, knowledge, live);
    if (!(await this.#ledger.renew())) return "retry" as const;
    if (decision.kind === "silent") return "ignore" as const;
    if (decision.kind === "react") {
      if (flags.social === "live") await message.react(decision.emoji);
      return "ignore" as const;
    }
    if (decision.kind !== "work") {
      if (flags.inline !== "live") return "ignore" as const;
      const reply = answer(
        job,
        decision.text,
        decision.kind === "clarify" || decision.text.endsWith("?"),
      );
      return { ...reply, ...subject, ...(knowledge.length && { memory: references(knowledge) }) };
    }
    if (flags.threading !== "live") return "ignore" as const;
    if (live?.progress?.blocked)
      return answer(
        job,
        live.prompt
          ? "I'm waiting for the requester to reply to my question."
          : "There's an open review in this thread. Use its buttons or start a separate thread.",
      );
    if (live && !separate.test(text))
      return answer(job, "Is that a separate task or a change to the current one?", true);
    return this.#work(job, data, decision.title, branch, knowledge);
  }
  async #allowed(job: { thread: string; parent: string; owner: string; organizer: boolean }) {
    const result = await access(this.#client, job.thread, job.parent, job.owner);
    return result.map(
      (value) =>
        value !== "ignore" &&
        (!job.organizer ||
          (organizerDestination(job.parent, this.#config) &&
            value.member.roles.cache.has(organizerRole))),
    );
  }

  async #unverified(job: Final, raw: string, text: string) {
    if (job.attempt) await this.#finish(job.source, raw, "uncertain");
    else
      await this.#ledger.replace(
        job.source,
        raw,
        JSON.stringify({
          ...job,
          artifacts: undefined,
          memory: undefined,
          history: undefined,
          question: false,
          text,
        }),
      );
  }

  /** Keep the fenced job on a temporary read failure. A denied grant still retires it. */
  async #audience(job: Subject & { audit?: boolean | undefined }) {
    if (!job.organizer && !job.audit) return "allowed";
    const auth = discordAuth(job);
    let transient = false;
    const read = (path: string) =>
      discordRead(path, () => {
        transient = true;
      });
    const verified = job.audit
      ? await recheckCapability(auth, "organization.read", read)
      : await recheckAudience(auth, read);
    if (verified) return "allowed";
    return transient ? "retry" : "denied";
  }

  async #visible(job: Final, raw: string) {
    const auth = discordAuth(job);
    // Attachment downloads may take time. Refresh the audience again after the download.
    const audience = job.artifacts ? await this.#audience(job) : "allowed";
    if (audience === "retry") return false;
    if (audience === "denied") {
      await this.#finish(job.source, raw, job.attempt ? "uncertain" : "retired");
      return false;
    }
    if (
      (job.history && !(await recheckHistory(auth, job.history))) ||
      (job.memory?.length && !(await stillVisible(job, job.memory, sourceCheck(this.#client, job))))
    ) {
      await this.#unverified(
        job,
        raw,
        "I couldn't verify the earlier sources. Start a new thread with the details you want me to use.",
      );
      return false;
    }
    return true;
  }

  async #post(job: Final, raw: string) {
    const cards =
      job.objective && !job.question && !job.audit
        ? await this.#ledger.embeds(job.source)
        : undefined;
    if (cards && Result.isError(cards)) return;
    const uploaded = job.artifacts ? await deliveryFiles(job, job.artifacts) : Result.ok([]);
    if (Result.isError(uploaded)) {
      await this.#unverified(
        job,
        raw,
        "I couldn't verify the files for this reply. Nothing was attached.",
      );
      return;
    }
    if (!(await this.#visible(job, raw))) return;
    const lookup = await Result.tryPromise(() => this.#client.channels.fetch(job.thread));
    if (Result.isError(lookup)) return;
    const target = lookup.value;
    if (!target?.isSendable()) return;
    const stamp = job.attempt ?? Date.now();
    if (!retryable(stamp, Date.now())) {
      await this.#finish(job.source, raw, "uncertain");
      return;
    }
    const saved = JSON.stringify({ ...job, attempt: stamp });
    if (!(await this.#ledger.replace(job.source, raw, saved))) return;
    if (!retryable(stamp, Date.now())) {
      await this.#finish(job.source, saved, "uncertain");
      return;
    }
    const payload = paint(job.text, job.source, job.channel === job.thread);
    const validCards = (value: unknown): value is APIEmbed[] =>
      renderEmbedsSchema.safeParse(value).success;
    if (cards?.value && validCards(cards.value)) payload.embeds = cards.value;
    if (uploaded.value.length) payload.files = [...(payload.files ?? []), ...uploaded.value];
    const post = await target.send(payload);
    if (!post.id) return;
    console.info("Discord reply", { ms: Date.now() - job.at, work: !!job.objective });
    if (job.branch && this.#flags(job.parent).context === "live") {
      await this.#paths.record(
        {
          parent: job.parent,
          channel: job.thread,
          owner: this.#client.user.id,
          at: Date.now(),
          source: post.id,
          reference: job.source,
          direct: false,
          text: "",
        },
        job.branch,
        { bot: true, question: job.question ?? false },
      );
    }
    await remember(this.#ledger, job, post.id);
    await this.#finish(job.source, saved, "delivered");
  }

  async #finish(source: string, raw: string, outcome: Outcome = "retired") {
    this.#typing.delete(source);
    await this.#ledger.finish(source, raw, outcome);
  }

  /** A new thread needs its own indicator even if the parent just showed one. */
  async #indicate(job: Received | Ready | Running) {
    const channel = job.phase === "received" ? job.channel : job.thread;
    const previous = this.#typing.get(job.source);
    const at = Date.now();
    if (previous?.channel === channel && at - previous.at < 8000) return;
    const pulse = { channel, at };
    this.#typing.set(job.source, pulse);
    await Result.tryPromise(async () => {
      const target = await this.#client.channels.fetch(channel);
      if (!(await this.#ledger.renew()) || this.#typing.get(job.source) !== pulse) return;
      if (target?.type === ChannelType.GuildText || target?.type === ChannelType.PublicThread)
        await target.sendTyping();
    });
  }

  async #admit(job: Received, raw: string) {
    const next = await this.#prepare(job);
    if (next === "retry") return;
    if (next === "ignore") {
      await this.#finish(job.source, raw);
      return;
    }
    const saved = JSON.stringify(next);
    if (await this.#ledger.replace(job.source, raw, saved)) await this.#step(next, saved);
  }

  async #start(job: Ready, raw: string) {
    const pending = await this.#pending();
    if (
      !pending.some((entry) => entry.raw === raw) ||
      pending.some(
        ({ job: item }) =>
          (item.phase === "received" ? item.channel : item.thread) === job.thread &&
          (item.phase === "running" || before(item.source, job.source)),
      )
    )
      return "retry" as const;
    const loaded = await loadRequest(this.#client, job);
    if (Result.isError(loaded)) {
      if (unavailable(loaded.error.cause)) await this.#finish(job.source, raw);
      return "retry" as const;
    }
    const data = loaded.value;
    if (data === "ignore" || data.text.length > 6000 || (!data.text && !data.files.length)) {
      await this.#finish(job.source, raw);
      return "retry" as const;
    }
    const { source, owner, parent, thread, organizer } = job;
    const branch =
      job.branch && this.#flags(parent).context === "live"
        ? await this.#paths.get(parent, job.branch)
        : undefined;
    const context =
      job.branch && this.#flags(parent).context === "live"
        ? await conversation(this.#client, job, branch?.refs ?? [], data)
        : "";
    if (!(await this.#ledger.renew())) return "retry" as const;
    void this.#track(this.#indicate(job));
    return contact(this.#config, {
      action: "start",
      origin: originOf(data),
      source,
      owner,
      parent,
      thread,
      organizer,
      text: data.text || "Review the attached files.",
      evidence: context,
      memory: job.memory,
      singleSource: !job.fragments?.length,
      files: data.files,
    });
  }

  async #delivery(job: Work) {
    const flags = this.#flags(job.parent);
    if (
      !includesChannel(this.#config.DISCORD_CHANNEL_IDS, job.parent) ||
      !Object.values(flags).includes("live") ||
      (job.phase === "ready" && flags.threading !== "live")
    )
      return "retire";
    if (
      Date.now() - job.at > 30 * 60_000 ||
      (job.phase === "paint" && job.attempt && !retryable(job.attempt, Date.now()))
    ) {
      console.warn("Expired Discord delivery needs review", job.source);
      return "retire";
    }
    if (job.phase === "running" && this.#interactions.waiting(job)) return "retry";
    if (job.phase === "received" || (job.phase === "running" && !job.organizer)) return "resume";
    const [allowed, audience] = await Promise.all([
      this.#allowed(job),
      job.phase === "paint" && !job.artifacts ? this.#audience(job) : "allowed",
    ]);
    if (Result.isError(allowed)) return unavailable(allowed.error.cause) ? "retire" : "retry";
    if (!allowed.value || audience === "denied") return "retire";
    return audience === "retry" ? "retry" : "resume";
  }

  async #step(job: Work, raw: string): Promise<void> {
    if (!(await this.#ledger.renew())) return;
    const delivery = await this.#delivery(job);
    if (delivery === "retry") return;
    if (delivery === "retire") {
      if (job.phase === "running") {
        if (job.organizer && job.turn && (await this.#ledger.renew()))
          await contact(this.#config, command(job, true));
        await this.#interactions.sync(job);
      }
      await this.#finish(
        job.source,
        raw,
        job.phase === "paint" && job.attempt !== undefined ? "uncertain" : "retired",
      );
      return;
    }
    if (job.phase === "received") {
      await this.#admit(job, raw);
      return;
    }
    if (job.phase === "paint") {
      await this.#post(job, raw);
      return;
    }
    if (job.phase === "running" && this.#changing.has(job.source)) return;
    if (job.phase === "running" && !job.progress?.blocked) void this.#track(this.#indicate(job));
    const result =
      job.phase === "ready"
        ? await this.#start(job, raw)
        : await contact(this.#config, command(job));
    if (result === "retry" || Result.isError(result) || !result.value.success) return;
    await this.#project(job, raw, result.value.data);
  }

  async #project(job: Ready | Running, raw: string, receipt: Parameters<typeof advance>[1]) {
    const next = advance(job, receipt);
    if (
      job.phase === "running" &&
      job.turn &&
      next !== job &&
      (job.progress?.blocked ||
        (receipt.kind === "pending" && receipt.approval) ||
        next.phase === "paint" ||
        job.organizer ||
        publicProjectReview(job.parent, this.#config)) &&
      !(await this.#interactions.sync(
        job,
        receipt.kind === "pending" ? receipt.approval : undefined,
        "progress" in receipt ? receipt.progress?.revision : undefined,
      ))
    )
      return;
    const saved = JSON.stringify(next);
    if (next === job || (saved !== raw && !(await this.#ledger.replace(job.source, raw, saved))))
      return;
    if (next.phase === "paint") await this.#step(next, saved);
    if (next.phase === "running" && receipt.kind === "pending" && receipt.question)
      await deliverQuestion(this.#client, this.#ledger, next, saved, receipt.question);
  }
}
