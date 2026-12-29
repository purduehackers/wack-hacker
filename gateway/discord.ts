/** @fileoverview One daemon owns Discord. Only the requester controls a live Eve turn. */
import type { LanguageModel } from "ai";
import { Result } from "better-result";
import { DiscordAPIError, ChannelType, type Client, type Message } from "discord.js";

import { conversation, groupRequest, originOf, recentChat } from "./context.ts";
import { control, status } from "./controls.ts";
import { modes } from "./features.ts";
import { access, Intake, loadRequest, type RequestData } from "./intake.ts";
import type { Ledger } from "./ledger.ts";
import { paint, retryable } from "./paint.ts";
import { Relationships, type Branch } from "./relationships.ts";
import { inlineRequested, route, social, needsWork, type Decision } from "./route.ts";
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

const organizerRole = "1012751663322382438";
const separate = /^(?:new (?:task|request)|independently|also |another |separate(?:ly)?\b)/iu;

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

/** The channel allowlist controls the pilot audience. */
export class Discord {
  readonly #client: Client<true>;
  readonly #config: Settings;
  readonly #ledger: Ledger;
  readonly #model: LanguageModel | undefined;
  readonly #paths: Relationships;
  readonly #intake: Intake;
  readonly #changing = new Set<string>();
  readonly #busy = new Set<string>();
  readonly #typing = new Map<string, { channel: string; at: number }>();

  constructor(client: Client<true>, config: Settings, ledger: Ledger, model?: LanguageModel) {
    this.#client = client;
    this.#config = config;
    this.#ledger = ledger;
    this.#model = model;
    this.#paths = new Relationships(ledger);
    this.#intake = new Intake(config, this.#paths);
  }

  async receive(message: Message) {
    const job = await this.#intake.receive(message);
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

  /** The same loop repairs lost admissions and picks up live work after a deployment. */
  async sweep() {
    const pending = await this.#pending();
    for (const { job, raw } of pending) void this.#handle(job, raw);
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

  async #status(job: Received, text: string, live?: Running | Ready) {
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
    const allowed = await this.#allowed(task);
    if (Result.isError(allowed) || !allowed.value)
      return answer(job, "I can't verify a task here.");
    const progress =
      this.#flags(job.parent).milestones === "live" && "progress" in task
        ? task.progress
        : undefined;
    return answer(job, status({ ...task, done: !live, progress }, "public", text));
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

  async #decide(
    job: Received,
    data: RequestData,
    branch: Branch | undefined,
    active: boolean,
  ): Promise<Decision> {
    const flags = this.#flags(job.parent);
    const inThread = job.channel !== job.parent;
    if (flags.inline !== "live" && !data.files.length) {
      const local = social(data.text);
      if (local.kind !== "decide") return local;
      if (!inThread && !needsWork(data.text)) return { kind: "silent" };
    }
    if (data.files.length || flags.inline !== "live" || (active && separate.test(data.text)))
      return {
        kind: "work",
        title: data.files.length ? "Review attachments" : "Project discussion",
      };
    return this.#inline(job, data, branch, active);
  }

  async #inline(job: Received, data: RequestData, branch: Branch | undefined, active: boolean) {
    const inThread = job.channel !== job.parent;
    const started = Date.now();
    const context =
      branch && (!inThread || active || inlineRequested(data.text))
        ? await conversation(this.#client, job, branch.refs, data)
        : "";
    const local = social(data.text);
    const recent =
      branch?.id === job.source &&
      !inThread &&
      !job.reference &&
      !job.implicit &&
      !groupRequest(data.text) &&
      (local.kind === "decide" || local.kind === "clarify") &&
      !needsWork(data.text)
        ? await recentChat(data, this.#client.user.id)
        : undefined;
    const origin = originOf(data);
    const decision = await route(data.text, this.#model, {
      origin,
      context,
      recent,
      speaker: job.owner,
      thread: inThread && !active,
      social: this.#flags(job.parent).social === "live",
      onUsage: ({ input, output }) => console.info("Discord router tokens", { input, output }),
      onFallback: (reason) => console.warn("Discord router fallback", { reason }),
    });
    console.info("Discord decision", {
      trigger: origin.trigger,
      room: origin.room,
      history: context ? "quotes" : recent?.length ? "recent" : "none",
      outcome: decision.kind,
      ms: Date.now() - started,
    });
    return decision;
  }

  async #work(job: Received, data: RequestData, title: string, branch?: Branch) {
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
    const organizer =
      this.#config.ORGANIZER_CHANNEL_IDS.includes(parent) &&
      data.member.roles.cache.has(organizerRole);
    if (job.channel !== parent) return { ...request, organizer, thread: channel };
    if (inlineRequested(data.text))
      return answer(
        job,
        "I need a thread for that. Start one on your message and mention me there.",
      );
    if (branch) {
      const winner = await this.#paths.reserve(parent, branch.id, source);
      if (winner !== source) return "retry" as const;
    }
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
    return { ...request, organizer, thread: thread.id };
  }

  async #prepare(job: Received) {
    const loaded = await loadRequest(this.#client, job);
    if (Result.isError(loaded))
      return unavailable(loaded.error.cause) ? ("ignore" as const) : ("retry" as const);
    const data = loaded.value;
    if (data === "ignore") return data;
    const { text } = data;
    const action = control(text);
    const flags = this.#flags(job.parent);
    if (action !== "other" && flags.followups !== "live") return "ignore" as const;
    const response = social(text);
    if (flags.inline === "live" && response.kind !== "silent" && response.kind !== "react")
      void this.#indicate(job);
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
    if (action === "status") return this.#status(job, text, live ?? queued);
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
    const branch = await this.#record(job, data);
    if (job.branch && flags.context === "live" && !branch) return "retry" as const;
    if (branch?.reservation === job.source && flags.threading === "live")
      return this.#work(job, data, "Project discussion", branch);
    if (branch?.thread && job.channel === job.parent) {
      return this.#redirect(job, branch.thread);
    }
    const decision = await this.#decide(job, data, branch, !!live);
    if (!(await this.#ledger.renew())) return "retry" as const;
    if (decision.kind === "silent") return "ignore" as const;
    if (decision.kind === "react") {
      if (flags.social === "live") await message.react(decision.emoji);
      return "ignore" as const;
    }
    if (decision.kind !== "work")
      return flags.inline === "live"
        ? answer(job, decision.text, decision.kind === "clarify" || decision.text.endsWith("?"))
        : ("ignore" as const);
    if (flags.threading !== "live") return "ignore" as const;
    if (live && !separate.test(text))
      return answer(job, "Is that a separate task or a change to the current one?", true);
    return this.#work(job, data, decision.title, branch);
  }
  async #allowed(job: { thread: string; parent: string; owner: string; organizer: boolean }) {
    const result = await access(this.#client, job.thread, job.parent, job.owner);
    return result.map(
      (value) =>
        value !== "ignore" &&
        (!job.organizer ||
          (this.#config.ORGANIZER_CHANNEL_IDS.includes(job.parent) &&
            value.member.roles.cache.has(organizerRole))),
    );
  }

  async #post(job: Final, raw: string) {
    const lookup = await Result.tryPromise(() => this.#client.channels.fetch(job.thread));
    if (Result.isError(lookup)) return;
    const target = lookup.value;
    if (!target?.isSendable()) return;
    const stamp = job.attempt ?? Date.now();
    if (!retryable(stamp, Date.now())) return;
    const saved = JSON.stringify({ ...job, attempt: stamp });
    if (!(await this.#ledger.replace(job.source, raw, saved))) return;
    const post = await target.send(paint(job.text, job.source, job.channel === job.thread));
    console.info("Discord reply", { ms: Date.now() - job.at, work: !!job.objective });
    if (post.id && job.branch && this.#flags(job.parent).context === "live") {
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
    await remember(this.#ledger, job);
    await this.#finish(job.source, saved);
  }

  async #finish(source: string, raw: string) {
    this.#typing.delete(source);
    await this.#ledger.finish(source, raw);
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
      if (this.#typing.get(job.source) !== pulse) return;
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
    const context = branch ? await conversation(this.#client, job, branch.refs, data) : "";
    if (!(await this.#ledger.renew())) return "retry" as const;
    void this.#indicate(job);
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
      files: data.files,
    });
  }

  async #delivery(job: Work) {
    const flags = this.#flags(job.parent);
    if (
      !this.#config.DISCORD_CHANNEL_IDS.includes(job.parent) ||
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
    if (job.phase === "received" || job.phase === "running") return "resume";
    const allowed = await this.#allowed(job);
    if (Result.isError(allowed)) return unavailable(allowed.error.cause) ? "retire" : "retry";
    return allowed.value ? "resume" : "retire";
  }

  async #step(job: Work, raw: string): Promise<void> {
    if (!(await this.#ledger.renew())) return;
    const delivery = await this.#delivery(job);
    if (delivery === "retry") return;
    if (delivery === "retire") {
      await this.#finish(job.source, raw);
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
    if (job.phase === "running") void this.#indicate(job);
    const result =
      job.phase === "ready"
        ? await this.#start(job, raw)
        : await contact(this.#config, command(job));
    if (result === "retry" || Result.isError(result) || !result.value.success) return;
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
