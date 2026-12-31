/** @fileoverview One daemon owns Discord. Controls keep the original task identity across retries. */

import { access } from "@wack/discord/access.ts";
import { DISCORD_IDS } from "@wack/discord/constants.ts";
import { includesChannel } from "@wack/discord/ids.ts";
import { retryable } from "@wack/discord/nonce.ts";
import { canUseBot, stagingDenied } from "@wack/discord/staging.ts";
import { Result } from "better-result";
import {
  DiscordAPIError,
  ChannelType,
  MessageFlags,
  type APIEmbed,
  type ButtonInteraction,
  type Client,
  type Message,
} from "discord.js";

import {
  capabilities,
  discordAuth,
  discordRead,
  organizerRole,
  recheckAudience,
  recheckCapability,
} from "../lib/access.ts";
import { deliveryFiles } from "../lib/artifacts.ts";
import { renderEmbedsSchema } from "../lib/embeds.ts";
import { recheckHistory } from "../lib/history.ts";
import type { MemoryHit } from "../lib/memory.ts";
import { captureReply } from "../lib/memory/capture.ts";
import { sourceCheck } from "../lib/memory/discord.ts";
import { recall, stillVisible } from "../lib/memory/recall.ts";
import type { Progress } from "../lib/progress.ts";
import type { Subject } from "../lib/wire.ts";
import { conversation, originOf } from "./context.ts";
import { auditCommand, status, type Fact } from "./controls.ts";
import { Initiative } from "./initiative.ts";
import { Intake, loadRequest, type RequestData } from "./intake.ts";
import { Interactions } from "./interactions.ts";
import type { Ledger, Outcome } from "./ledger.ts";
import { paint } from "./paint.ts";
import { notice, type Update } from "./progress.ts";
import { deliverQuestion, questionReply, submitQuestion } from "./question.ts";
import { Relationships, type Branch } from "./relationships.ts";
import { route, retry, report, workContext, type Decision } from "./route.ts";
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
  withCorrection,
  stopRequested,
  type Work,
  type Received,
  type Ready,
  type Running,
  type Final,
} from "./work.ts";

const fileProblem =
  "I couldn't stage the attachment in the workspace. Check the file type and available space, then attach it again.";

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
  readonly #paths: Relationships;
  readonly #intake: Intake;
  readonly #initiative: Initiative;
  readonly #interactions: Interactions;
  readonly #changing = new Set<string>();
  readonly #busy = new Set<string>();
  readonly #operations = new Set<Promise<unknown>>();
  readonly #typing = new Map<string, { channel: string; at: number }>();

  constructor(client: Client<true>, config: Settings, ledger: Ledger) {
    this.#client = client;
    this.#config = config;
    this.#ledger = ledger;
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
    if (job === "denied" || !canUseBot(this.#config, job.owner)) {
      if (
        message.channel.isSendable() &&
        (await this.#ledger.cas("denied:" + message.id, undefined, "sent", 86_400))
      )
        await message.channel.send(paint(stagingDenied, message.id, true));
      return false;
    }
    const branch =
      job.reference && job.branch ? await this.#paths.get(job.parent, job.branch) : undefined;
    const previous = branch?.refs.find(
      (ref) => ref.bot && ref.source === job.reference && ref.channel === job.channel,
    );
    pin(
      job,
      (await this.#pending()).map((entry) => entry.job),
      previous?.reference,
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

  /** Intake has already verified the speaker in this thread. A peer needs a live owner check. */
  async #statusAccess(
    speaker: Subject,
    task: Pick<Ready, "parent" | "thread" | "owner" | "organizer">,
  ) {
    if (speaker.owner === task.owner) return !task.organizer || speaker.organizer;
    const allowed = await this.#allowed(task);
    return Result.isOk(allowed) && allowed.value;
  }

  async #status(job: Received, data: RequestData, relevant: Work[], fact: Fact, live?: Running) {
    const target =
      live ??
      relevant.find((item): item is Ready => item.phase === "ready" && item.thread === job.channel);
    const competing = relevant.some(
      (item) =>
        item !== target &&
        (item.phase === "received"
          ? item.channel === job.channel
          : item.thread === job.channel && !!item.objective),
    );
    const task = target ?? (await latest(this.#ledger, job.channel)).task;
    if (
      !task ||
      task.thread !== job.channel ||
      task.parent !== job.parent ||
      !before(task.source, job.source)
    )
      return answer(job, "I can't verify a task here.");
    const speaker = this.#subject(job, data);
    if (!(await this.#statusAccess(speaker, task)))
      return answer(job, "I can't verify a task here.");
    const progress = "progress" in task ? task.progress : undefined;
    const viewer = job.owner === task.owner ? "requester" : "public";
    const snapshot = { ...task, done: !target, progress };
    const command = auditCommand(speaker, task, fact, job.reference);
    if (command && !competing && (!task.branch || !job.branch || job.branch === task.branch)) {
      const result = await contact(this.#config, command);
      const receipt = Result.isOk(result) && result.value.data;
      if (receipt && receipt.kind === "audit")
        return {
          ...answer(job, status(snapshot, viewer, fact, receipt)),
          ...speaker,
          audit: true as const,
        };
    }
    const summary = status(snapshot, viewer, fact);
    if (fact !== "status") return answer(job, summary);
    const text = await report({
      question: data.text,
      facts: summary,
      previous: live?.notices?.last,
    });
    return answer(job, text || summary);
  }

  async #change(job: Received, data: RequestData, stop: boolean, live?: Running) {
    const target = job.target;
    if (live && job.owner !== live.owner && !(stop && this.#subject(job, data).organizer)) {
      const suggestion = data.inputs[0];
      if (!stop && suggestion && job.branch)
        await this.#paths.record(suggestion, job.branch, { suggestion: true });
      return answer(
        job,
        stop
          ? "Only the requester or an organizer in this thread can stop this task."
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
      return answer(job, "I can't find the original task running here.");
    const allowed = await this.#allowed(live);
    if (Result.isError(allowed) || !allowed.value)
      return answer(job, "I can't verify access to this task.");
    if (!stop && live.progress?.blocked)
      return answer(
        job,
        live.prompt
          ? "Reply directly to my open question with the change."
          : "Cancel the pending draft before asking me to change it.",
      );
    if (this.#changing.has(live.source)) return "retry" as const;
    this.#changing.add(live.source);
    const result = await Result.tryPromise(() =>
      this.#mutate(job, data, live, stop, target.revision),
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

  async #mutate(job: Received, data: RequestData, live: Running, stop: boolean, revision: number) {
    const op = await this.#target(live);
    if (op.action !== "stop" || !(await this.#ledger.renew())) return "retry" as const;
    const result = await contact(
      this.#config,
      stop
        ? { ...op, actor: job.owner }
        : {
            ...op,
            action: "amend",
            actor: job.owner,
            correction: job.source,
            revision,
            text: data.text || "Use the attached files.",
            files: data.files,
          },
    );
    if (Result.isError(result) || !result.value.success) return "retry" as const;
    const receipt = result.value.data;
    if (stop) {
      const accepted = stopRequested(op, receipt);
      if (accepted) {
        const row = (await this.#pending()).find((entry) => entry.job.source === live.source);
        if (
          row?.job.phase === "running" &&
          row.job.session === op.session &&
          (!row.job.turn || row.job.turn === op.turn)
        )
          await this.#ledger.replace(
            live.source,
            row.raw,
            JSON.stringify(advance(row.job, receipt)),
          );
      }
      return answer(job, accepted ? "I requested a stop." : "I couldn't confirm a stop.");
    }
    if (receipt.kind === "rejected" && receipt.reason === "files") return answer(job, fileProblem);
    if (receipt.kind !== "amended" || receipt.revision !== revision + 1)
      return answer(job, "I couldn't apply that change to the original task.");
    const row = (await this.#pending()).find((item) => item.job.source === live.source);
    if (row?.job.phase === "running") {
      const amended = withCorrection(
        row.job,
        op,
        receipt.revision,
        data.text || "Use the attached files.",
      );
      if (amended !== row.job)
        await this.#ledger.replace(live.source, row.raw, JSON.stringify(amended));
    }
    return answer(job, "I received your change.");
  }

  async #record(job: Received, data: RequestData) {
    let branch: Branch | undefined;
    if (job.branch) {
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
    const roles = data.member.roles.cache;
    const organizer = roles.has(organizerRole) || roles.has(DISCORD_IDS.roles.ADMIN);
    return { parent, source, owner, organizer, thread };
  }

  async #knowledge(subject: Subject, text: string): Promise<MemoryHit[]> {
    const result = await Result.tryPromise(() =>
      recall(subject, text, sourceCheck(this.#client, subject)),
    );
    return Result.isOk(result) ? result.value : [];
  }

  async #decide(
    job: Received,
    data: RequestData,
    branch: Branch | undefined,
    knowledge: Promise<MemoryHit[]>,
    active?: Running,
  ): Promise<Decision> {
    const started = Date.now();
    const context = branch ? await conversation(this.#client, job, branch.refs, data) : "";
    const origin = originOf(data);
    const subject = this.#subject(job, data);
    const grants = capabilities(discordAuth(subject));
    const current = workContext(active, subject);
    const decision = await route(data.text, undefined, {
      origin,
      activeThreadTask:
        !!active &&
        active.parent === job.parent &&
        active.thread === job.channel &&
        job.channel !== job.parent,
      destination: subject,
      environment: {
        capabilities: grants,
        knowledge: await knowledge,
        ...(data.files.length && { attachments: data.files.length }),
        ...current,
      },
      context,
      speaker: job.owner,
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
    { title, inline, recap }: Extract<Decision, { kind: "work" }>,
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
      recap,
    };
    const subject = this.#subject(job, data);
    const here = async () => ({
      ...request,
      ...subject,
      memory: references(knowledge ?? (await this.#knowledge(subject, data.text))),
    });
    if (job.channel !== parent || inline) return here();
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
      return here();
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
    void this.#track(this.#indicate(job));
    const pending = await this.#pending();
    if (!pending.some((entry) => entry.job.source === job.source)) return "retry" as const;
    const records = pending
      .map((entry) => entry.job)
      .filter((item) => before(item.source, job.source));
    const relevant =
      job.channel === job.parent ? records.filter((item) => item.owner === job.owner) : records;
    const active = relevant.filter(
      (item): item is Running => item.phase === "running" && item.thread === job.channel,
    );
    const live =
      active.find((item) => item.source === job.target?.source) ??
      active.find((item) => item.owner === job.owner) ??
      active[0];
    if (job.control) return this.#change(job, data, job.control === "stop", live);
    if (job.answerTo) return this.#question(job, data, relevant, live);
    if (
      job.branch &&
      records.some(
        (item) =>
          item.branch === job.branch && (item.phase === "received" || item.phase === "paint"),
      )
    )
      return "retry" as const;
    return this.#respond(job, data, relevant, live);
  }

  async #question(job: Received, data: RequestData, relevant: Work[], live?: Running) {
    if (!live || live.prompt !== job.answerTo) return "ignore" as const;
    if (data.text) {
      const decision = await route(data.text, undefined, {
        pendingQuestion: true,
        activeThreadTask: true,
        origin: originOf(data),
      });
      if (decision === retry) return answer(job, retry.text);
      if (decision.kind === "stop") return { ...job, control: decision.kind };
      if (decision.kind === "status") return this.#status(job, data, relevant, decision.fact, live);
    }
    const outcome = await submitQuestion(this.#ledger, this.#config, job, data);
    if (outcome === "files") return answer(job, fileProblem);
    return outcome === "rejected"
      ? answer(
          job,
          "I couldn't apply that reply to the open question. Please reply to the current question.",
        )
      : outcome;
  }

  async #respond(job: Received, data: RequestData, relevant: Work[], live?: Running) {
    const { text, message } = data;
    const subject = this.#subject(job, data);
    const recallTask = this.#knowledge(subject, text);
    const branch = await this.#record(job, data);
    if (job.branch && !branch) return "retry" as const;
    if (branch?.reservation === job.source)
      return this.#work(job, data, { kind: "work", title: "Project discussion" }, branch);
    const [decision, knowledge] = await Promise.all([
      this.#decide(job, data, branch, recallTask, live),
      recallTask,
    ]);
    if (!(await this.#ledger.renew())) return "retry" as const;
    if (decision.kind === "status") return this.#status(job, data, relevant, decision.fact, live);
    // Persist the decision so a retry after a lost receipt cannot turn it into a chat reply.
    if (decision.kind === "stop" || decision.kind === "amend")
      return { ...job, control: decision.kind };
    if (decision.kind === "silent") return "ignore" as const;
    if (decision.kind === "react") {
      await message.react(decision.emoji);
      if (!job.implicit && !job.fragments?.length)
        void this.#track(captureReply(subject, text, decision.emoji, decision.observation));
      return "ignore" as const;
    }
    if (decision.kind !== "work") {
      if (decision.kind === "reply" && !job.implicit && !job.fragments?.length)
        void this.#track(captureReply(subject, text, decision.text, decision.observation));
      const reply = answer(
        job,
        decision.text,
        decision.kind === "clarify" || decision.text.endsWith("?"),
      );
      return { ...reply, ...subject, ...(knowledge.length && { memory: references(knowledge) }) };
    }
    if (branch?.thread && job.channel === job.parent && !decision.inline)
      return this.#redirect(job, branch.thread);
    return this.#work(job, data, decision, branch, knowledge);
  }
  async #destination(job: Pick<Subject, "thread" | "parent" | "owner" | "organizer">) {
    const result = await access(this.#client, job.thread, job.parent, job.owner);
    return result.map((value) =>
      value !== "ignore" &&
      (!job.organizer ||
        value.member.roles.cache.has(organizerRole) ||
        value.member.roles.cache.has(DISCORD_IDS.roles.ADMIN))
        ? value.room
        : false,
    );
  }

  async #allowed(job: Pick<Subject, "thread" | "parent" | "owner" | "organizer">) {
    return (await this.#destination(job)).map(Boolean);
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
    await this.#recordReply(job, post.id, job.question);
    await remember(this.#ledger, job, post.id);
    await this.#finish(job.source, saved, "delivered");
  }

  async #recordReply(job: Ready | Running | Final, id: string, question = false) {
    if (job.branch) {
      await this.#paths.record(
        {
          parent: job.parent,
          channel: job.thread,
          owner: this.#client.user.id,
          at: Date.now(),
          source: id,
          reference: job.source,
          direct: false,
          text: "",
        },
        job.branch,
        { bot: true, question },
      );
    }
  }

  /** Reserve an optional update in the same fenced transition as its work. Only final replies retry. */
  async #save(job: Work, raw: string, previous?: Progress) {
    const active = job.phase === "ready" || job.phase === "running" ? job : undefined;
    const update = active && notice(active, previous);
    if (active && update?.kind === "announce") active.notices = { at: Date.now() };
    const saved = JSON.stringify(job);
    if (saved === raw) return { saved, current: true };
    const current = await this.#ledger.replace(job.source, raw, saved);
    if (current && active && update && update.kind !== "quiet") {
      const post = this.#announce(active, saved, update);
      if (update.kind === "announce") await Result.tryPromise(() => post);
      else void this.#track(post);
    }
    return { saved, current };
  }

  async #announce(job: Ready | Running, saved: string, update: Update) {
    const text = update.kind === "announce" ? update.text : await report(update.context);
    if (!text || text === job.notices?.last) return;
    const target = await this.#destination(job);
    if (
      Result.isError(target) ||
      !target.value ||
      !(await this.#ledger.replace(job.source, saved, saved))
    )
      return;
    const post = await target.value.send({
      ...paint(text, job.source, job.thread === job.channel),
      nonce: "p" + Bun.CryptoHasher.hash("sha256", saved, "hex").slice(0, 24),
      flags: MessageFlags.SuppressNotifications,
    });
    if (update.kind === "consider" && job.notices)
      await this.#ledger.replace(
        job.source,
        saved,
        JSON.stringify({ ...job, notices: { ...job.notices, last: text } }),
      );
    await this.#recordReply(job, post.id);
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
    const { current, saved } = await this.#save(next, raw);
    if (current) await this.#step(next, saved);
  }

  async #start(job: Ready, raw: string) {
    const pending = await this.#pending();
    if (!pending.some((entry) => entry.raw === raw)) return "retry" as const;
    const related = pending.filter(
      ({ job: item }) =>
        item.owner === job.owner &&
        before(item.source, job.source) &&
        (item.phase === "received" ? item.channel : item.thread) === job.thread,
    );
    if (related.some(({ job: item }) => item.phase === "received" || item.phase === "ready"))
      return "retry" as const;
    // Persist the session choice before admission so a lost response cannot start a second turn.
    if (!job.isolated && related.some(({ job: item }) => item.phase === "running")) {
      await this.#ledger.replace(job.source, raw, JSON.stringify({ ...job, isolated: true }));
      return "retry" as const;
    }
    const loaded = await loadRequest(this.#client, job);
    if (Result.isError(loaded)) {
      if (unavailable(loaded.error.cause)) await this.#finish(job.source, raw);
      return "retry" as const;
    }
    const data = loaded.value;
    if (data === "ignore" || (!data.text && !data.files.length)) {
      await this.#finish(job.source, raw);
      return "retry" as const;
    }
    const { source, owner, parent, thread, organizer } = job;
    const branch = job.branch ? await this.#paths.get(parent, job.branch) : undefined;
    const context = job.branch
      ? await conversation(this.#client, job, branch?.refs ?? [], data)
      : "";
    if (!(await this.#ledger.renew())) return "retry" as const;
    void this.#track(this.#indicate(job));
    return contact(this.#config, {
      action: "start",
      origin: originOf(data),
      isolated: job.isolated,
      recap: job.recap,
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
    if (!canUseBot(this.#config, job.owner)) return "retire";
    if (!includesChannel(this.#config.DISCORD_CHANNEL_IDS, job.parent)) return "retire";
    if (
      Date.now() - job.at > (job.phase === "received" ? 30 : 150) * 60_000 ||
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
    if (job.phase === "ready" && Date.now() - job.at > 30 * 60_000) {
      await this.#save(
        advance(job, {
          kind: "answer",
          text: "The request expired in the queue before I could start it.",
        }),
        raw,
      );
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
        job.organizer) &&
      !(await this.#interactions.sync(
        job,
        receipt.kind === "pending" ? receipt.approval : undefined,
        "progress" in receipt ? receipt.progress?.revision : undefined,
      ))
    )
      return;
    if (next === job) return;
    const { current, saved } = await this.#save(
      next,
      raw,
      job.phase === "running" ? job.progress : undefined,
    );
    if (!current) return;
    if (next.phase === "paint") await this.#step(next, saved);
    if (next.phase === "running" && receipt.kind === "pending" && receipt.question)
      await deliverQuestion(this.#client, this.#ledger, next, saved, receipt.question);
  }
}
