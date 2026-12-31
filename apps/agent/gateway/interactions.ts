/** @fileoverview Redis owns each review card. Only the current Discord writer can act on it. */

import { includesChannel } from "@wack/discord/ids.ts";
import { retryable } from "@wack/discord/nonce.ts";
import { canUseBot, stagingDenied } from "@wack/discord/staging.ts";
import { Result } from "better-result";
import { type Client, MessageFlags } from "discord.js";
import { z } from "zod";

import { discordAuth, guildId, recheckCapability } from "../lib/access.ts";
import { actionStore } from "../lib/actions.ts";
import { approvalMatches, permits } from "../lib/policy.ts";
import { approval, type Approval, decision } from "../lib/wire.ts";
import { executeEffect } from "./effects.ts";
import type { Ledger } from "./ledger.ts";
import { closedCard, paintRecord, pendingCard, repaint, reviewCard, reviewCopy } from "./paint.ts";
import type { Settings } from "./settings.ts";
import { contact, decode, type Running } from "./work.ts";

const card = z.strictObject({
  paint: paintRecord,
  action: z.string().min(1).max(300).optional(),
  outcome: z
    .union([decision.pick({ actor: true, decision: true }), z.literal(["Expired", "Withdrawn"])])
    .optional(),
  review: approval.shape.review,
  capability: approval.shape.capability,
  expiresAt: approval.shape.expiresAt,
  session: decision.shape.session,
  turn: decision.shape.turn,
  revision: z.int().nonnegative(),
});
type Card = z.output<typeof card>;

interface Button {
  guildId: string | null;
  applicationId: string;
  channelId: string;
  customId: string;
  user: { id: string; bot: boolean };
  message: { id: string; author: { id: string } };
  deferUpdate(): Promise<unknown>;
  followUp(options: { flags: MessageFlags.Ephemeral; content: string }): Promise<unknown>;
}

function parse(raw: string) {
  const result = Result.try((): unknown => JSON.parse(raw));
  return card.safeParse(Result.isOk(result) ? result.value : raw).data;
}

function key(job: Running) {
  return "review:" + job.source;
}

function current(record: Card, job: Running) {
  return record.session === job.session && record.turn === job.turn;
}

function eligible(record: Card, button: Button, now: number) {
  const state = record.paint;
  return (
    !state.terminal &&
    state.phase === "applied" &&
    state.messageId === button.message.id &&
    record.expiresAt > now
  );
}

function finished({ paint }: Card) {
  return (
    paint.phase === "uncertain" ||
    paint.phase === "discarded" ||
    (paint.phase === "applied" && paint.terminal)
  );
}

/** Recover a settled click if the gateway lost Eve's reply before saving the edit. */
async function receipt(
  job: Running,
  record: Card,
  now: number,
): Promise<NonNullable<Card["outcome"]>> {
  const saved = await actionStore()?.read(record.paint.targetId);
  if (saved && Result.isOk(saved)) {
    const { sessionId, turnId, principalId, approverId, status } = saved.value;
    if (
      sessionId === record.session &&
      turnId === record.turn &&
      principalId === job.owner &&
      approverId &&
      approvalMatches(approverId === job.owner, record.review)
    ) {
      if (status === "denied") return { actor: approverId, decision: "deny" };
      if (["authorized", "executing", "confirmed", "unknown", "failed"].includes(status))
        return { actor: approverId, decision: "approve" };
    }
  }
  return record.expiresAt <= now ? "Expired" : "Withdrawn";
}

/** Button data must never supply a turn ID, a principal, or any tool arguments. */
export class Interactions {
  readonly #client: Client<true>;
  readonly #config: Settings;
  readonly #ledger: Ledger;
  readonly #check: typeof recheckCapability;
  readonly #now: () => number;
  readonly #pollAt = new Map<string, number>();
  readonly #submitting = new Set<string>();

  constructor(
    client: Client<true>,
    config: Settings,
    ledger: Ledger,
    check = recheckCapability,
    now = Date.now,
  ) {
    this.#client = client;
    this.#config = config;
    this.#ledger = ledger;
    this.#check = check;
    this.#now = now;
  }

  #enabled(job: Running, capability?: Approval["capability"]) {
    if (!canUseBot(this.#config, job.owner)) return false;
    if (!includesChannel(this.#config.DISCORD_CHANNEL_IDS, job.parent)) return false;
    return permits(job.organizer, capability === "public.create" ? "public" : "organizers");
  }

  async #save(job: Running, before: string | undefined, after: Card) {
    return this.#ledger.cas(key(job), before, JSON.stringify(after), 86_400);
  }

  /** A fresh worker polls immediately. A visible card needs periodic source checks, not a busy loop. */
  waiting(job: Running) {
    if (this.#submitting.has(job.source)) return true;
    return (
      !!job.progress?.blocked &&
      (this.#enabled(job) || this.#enabled(job, "organization.write")) &&
      (this.#pollAt.get(job.source) ?? 0) > this.#now()
    );
  }

  async #live(job: Running) {
    const rows = await this.#ledger.entries();
    return rows.some(([source, raw]) => {
      if (source !== job.source) return false;
      const currentJob = decode(raw).data;
      return (
        currentJob?.phase === "running" &&
        currentJob.session === job.session &&
        currentJob.turn === job.turn &&
        currentJob.parent === job.parent &&
        currentJob.thread === job.thread &&
        currentJob.owner === job.owner &&
        currentJob.organizer === job.organizer
      );
    });
  }

  /** Keep the terminal revision even after the turn ends. A late poll cannot reopen it. */
  async sync(job: Running, request?: Approval, stamp?: number): Promise<boolean> {
    this.#pollAt.delete(job.source);
    const done = await this.#project(job, request, stamp);
    if (done && request && !request.dispatch)
      this.#pollAt.set(job.source, Math.min(request.expiresAt, this.#now() + 15_000));
    return done;
  }

  async #project(job: Running, request?: Approval, stamp?: number): Promise<boolean> {
    const revision = stamp ?? job.progress?.revision ?? 0;
    if (!job.turn || revision < (job.progress?.revision ?? 0)) return true;
    const raw = await this.#ledger.read(key(job));
    const prior = raw && parse(raw);
    if (raw && !prior) return false;
    if (prior && (!current(prior, job) || (stamp !== undefined && revision < prior.revision)))
      return true;
    if (request?.dispatch) {
      if (!prior || !(await this.#execute(job, prior, request))) return false;
      return this.#refresh(job, raw, prior, undefined, revision);
    }
    const active =
      request && request.expiresAt > this.#now() && this.#enabled(job, request.capability)
        ? request
        : undefined;
    if (prior && (prior.paint.targetId === active?.id || !active || !finished(prior)))
      return this.#refresh(job, raw, prior, active, revision);
    if (!active) return true;
    return this.#render(
      job,
      raw,
      {
        paint: pendingCard(active.id),
        action: reviewCopy(active).action,
        expiresAt: active.expiresAt,
        review: active.review,
        capability: active.capability,
        session: job.session,
        turn: job.turn,
        revision,
      },
      active,
    );
  }

  /** Recovery can consume a grant after the buttons close, but only for the card originally sent. */
  async #execute(job: Running, prior: Card, request: Approval) {
    if (
      !prior.paint.messageId ||
      prior.paint.targetId !== request.id ||
      prior.capability !== "organization.write" ||
      request.capability !== prior.capability ||
      prior.review !== request.review ||
      prior.expiresAt !== request.expiresAt ||
      request.expiresAt <= this.#now() ||
      !this.#enabled(job, request.capability)
    )
      return false;
    return executeEffect(
      this.#client,
      job,
      request,
      async () =>
        this.#enabled(job, "organization.write") &&
        (await this.#live(job)) &&
        (await this.#ledger.renew()),
    );
  }

  /** Close the first card before presenting another call from the same model step. */
  async #refresh(
    job: Running,
    raw: string | undefined,
    prior: Card,
    active: Approval | undefined,
    revision: number,
  ) {
    const same = prior.paint.targetId === active?.id;
    const closing = !same || prior.paint.terminal;
    const paint = closing ? repaint(prior.paint, { type: "close" }) : prior.paint;
    const next = { ...prior, paint, revision: Math.max(revision, prior.revision) };
    if (closing && paint.messageId && !finished(prior))
      next.outcome ??= await receipt(job, prior, this.#now());
    const done = await this.#render(job, raw, next, closing ? undefined : active);
    return done && (same || !active);
  }

  /** Store the nonce window before sending. Only the matching claim can acknowledge the revision. */
  async #render(job: Running, raw: string | undefined, record: Card, request?: Approval) {
    const claim = crypto.randomUUID();
    const paint = repaint(record.paint, { type: "claim", claim, now: this.#now() });
    const claimed = { ...record, paint };
    const saved = JSON.stringify(claimed);
    if (saved !== raw && !(await this.#save(job, raw, claimed))) return false;
    if (paint.claim !== claim) return paint.phase !== "claimed";
    const update = await Result.tryPromise(async () => {
      const channel = await this.#client.channels.fetch(job.thread);
      if (!channel?.isSendable() || channel.id !== job.thread) return "retry" as const;
      if (
        request &&
        (!(await this.#check(discordAuth(job), record.capability ?? "memory.review")) ||
          !(await this.#live(job)))
      )
        return "retry" as const;
      if (!(await this.#ledger.cas(key(job), saved, saved, 86_400))) return "retry" as const;
      // The Discord nonce can expire while the writer checks permissions.
      const now = this.#now();
      if (paint.attempt === undefined || !retryable(paint.attempt, now)) return "retry" as const;
      if (paint.terminal && paint.messageId)
        return channel.messages.edit(
          paint.messageId,
          closedCard(record.action, record.outcome ?? "Withdrawn"),
        );
      if (request && request.expiresAt > now)
        return channel.send(reviewCard(request, this.#client.user.username));
      return "retry" as const;
    });
    const message = Result.isOk(update) && update.value !== "retry" && update.value;
    const result = message
      ? repaint(paint, { type: "ack", claim, messageId: message.id, now: this.#now() })
      : repaint(paint, { type: "release", claim, now: this.#now() });
    return (
      (await this.#save(job, saved, { ...record, paint: result })) && result.phase === "applied"
    );
  }

  /** Even an authentic card is stale if its turn is no longer in the pending ledger. */
  async #lookup(channel: string, id: string) {
    const matches = [];
    for (const [source, raw] of await this.#ledger.entries()) {
      const job = decode(raw).data;
      if (job?.phase !== "running" || !job.turn || source !== job.source || job.thread !== channel)
        continue;
      const stored = await this.#ledger.read(key(job));
      const record = stored && parse(stored);
      if (
        !record ||
        !current(record, job) ||
        record.paint.targetId !== id ||
        !this.#enabled(job, record.capability)
      )
        continue;
      matches.push({ job, record, raw, stored });
    }
    return matches.length === 1 ? matches[0] : ("unmatched" as const);
  }

  /** A click from the right person on another message cannot settle this review. */
  async #submit(button: Button, id: string, option: "approve" | "deny") {
    const match = await this.#lookup(button.channelId, id);
    if (!match || match === "unmatched") return false;
    const { job, record, raw, stored } = match;
    const { source, session, turn, owner, parent, thread, organizer } = job;
    if (!turn) return false;
    const actor = button.user.id;
    if (
      !eligible(record, button, this.#now()) ||
      !approvalMatches(actor === job.owner, record.review) ||
      this.#submitting.has(source)
    )
      return false;
    // Polling during a decision can repeat authorization and cancel the same turn.
    this.#submitting.add(source);
    using _resume = {
      [Symbol.dispose]: () => {
        this.#submitting.delete(source);
        this.#pollAt.delete(source);
      },
    };
    if (
      !(await this.#check(discordAuth(job), record.capability ?? "memory.review")) ||
      (actor !== job.owner &&
        !(await this.#check(
          discordAuth({ ...job, owner: actor }),
          record.capability ?? "memory.review",
        )))
    )
      return false;
    if (
      !(await this.#ledger.replace(source, raw, raw)) ||
      !(await this.#ledger.cas(key(job), stored, stored, 86_400)) ||
      !eligible(record, button, this.#now())
    )
      return false;
    const response = await contact(this.#config, {
      source,
      session,
      turn,
      owner,
      parent,
      thread,
      organizer,

      action: "respond",
      actor,
      id,
      decision: option,
    });
    if (Result.isError(response) || !response.value.success) return false;
    const result = response.value.data;
    if (result.kind !== "pending" || result.session !== session || result.turn !== turn)
      return false;
    await this.#render(job, stored, {
      ...record,
      outcome: { actor, decision: option },
      paint: repaint(record.paint, { type: "close" }),
    });
    return true;
  }

  /** A successful click updates the card itself. Only failures need a private response. */
  async receive(button: Button) {
    const [prefix, id, option, ...rest] = button.customId.split(":");
    if (
      prefix !== "wack" ||
      !id ||
      !approval.shape.id.safeParse(id).success ||
      rest.length ||
      (option !== "approve" && option !== "deny") ||
      button.guildId !== guildId ||
      button.user.bot ||
      button.message.author.id !== this.#client.user.id ||
      button.applicationId !== this.#config.DISCORD_BOT_CLIENT_ID ||
      !(await this.#ledger.renew())
    )
      return;
    await button.deferUpdate();
    if (!canUseBot(this.#config, button.user.id)) {
      await button.followUp({ flags: MessageFlags.Ephemeral, content: stagingDenied });
      return;
    }
    const accepted = await this.#submit(button, id, option);
    if (!accepted && (await this.#ledger.renew()))
      await button.followUp({
        flags: MessageFlags.Ephemeral,
        content: "I couldn't confirm that decision. Check the current request and your access.",
      });
  }
}
