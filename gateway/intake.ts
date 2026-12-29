/** @fileoverview Decide whether to listen, remember a reply edge or admit one speaker's request. */

import { Result, type InferOk } from "better-result";
import { ChannelType, type Client, type Message, MessageReferenceType } from "discord.js";

import { collectFiles } from "../shared/attachments.ts";
import { addressed, refreshAccess } from "../shared/discord-access.ts";
import { includesChannel } from "../shared/discord-ids.ts";
import { guildId } from "../shared/discord-members.ts";
import { attention, Bursts } from "./attention.ts";
import { control } from "./controls.ts";
import type { Input, Relationships } from "./relationships.ts";
import { social } from "./route.ts";
import type { Settings } from "./settings.ts";
import type { Ready, Received } from "./work.ts";

function input(message: Message, parent: string, bot: string): Input {
  const content = message.content.trimStart();
  const mention = ["<@" + bot + ">", "<@!" + bot + ">"].find((token) => content.startsWith(token));
  return {
    source: message.id,
    channel: message.channelId,
    parent,
    owner: message.author.id,
    text: content.slice(mention?.length ?? 0).trim(),
    reference: message.reference?.messageId,
    at: Date.now(),
    direct: addressed(
      content,
      bot,
      message.mentions.users.has(bot),
      message.mentions.repliedUser?.id,
    ),
  };
}

function ordinary(message: Message) {
  return (
    !message.author.bot &&
    !message.webhookId &&
    !message.system &&
    message.guildId === guildId &&
    message.reference?.type !== MessageReferenceType.Forward
  );
}

/** A reference to a human may contribute to the discussion without asking Wack to speak. */
export class Intake {
  readonly #bursts = new Bursts();
  readonly #paths: Relationships;
  readonly #config: Settings;

  constructor(config: Settings, paths: Relationships) {
    this.#paths = paths;
    this.#config = config;
  }

  async receive(
    message: Message,
    observe?: (message: Message) => Promise<void>,
  ): Promise<Received | "ignore"> {
    if (!message.inGuild() || !ordinary(message)) return "ignore" as const;
    const room = message.channel;
    if (room.type !== ChannelType.GuildText && room.type !== ChannelType.PublicThread)
      return "ignore" as const;
    const parent = room.isThread() ? room.parentId : room.id;
    if (!parent || !includesChannel(this.#config.DISCORD_CHANNEL_IDS, parent))
      return "ignore" as const;
    const request = input(message, parent, this.#config.DISCORD_BOT_CLIENT_ID);
    if (
      !request.direct &&
      (message.mentions.users.some((user) => user.id !== message.mentions.repliedUser?.id) ||
        /^(?:[>!/`]|<@|@everyone|@here)/iu.test(request.text))
    )
      return "ignore" as const;
    return this.#select(request, () => observe?.(message));
  }

  async #merge(
    fragment: Input & { branch: string | undefined },
    action: ReturnType<typeof control>,
    closed: boolean,
  ) {
    const { channel, owner, reference, branch, direct, parent } = fragment;
    if (!this.#bursts.pending(channel, owner, reference, branch)) return false;
    if (action === "stop" || closed) {
      this.#bursts.cancel(channel, owner, reference, branch);
      return closed || channel === parent;
    }
    if (direct || action !== "other") return false;
    await this.#bursts.collect(fragment);
    return true;
  }

  async #select(
    request: Input,
    observe: () => Promise<void> | undefined,
  ): Promise<Received | "ignore"> {
    const { parent } = request;
    const resolved = await this.#paths.resolve(request);
    const match = resolved?.kind === "match" ? resolved : undefined;
    const { channel, owner, reference, source, at, text } = request;
    const branch = match?.branch;
    const reply = branch?.refs.some((ref) => ref.bot && ref.source === reference);
    const direct = request.direct || !!reply;
    const action = control(text);
    const local = social(text).kind;
    const closed = local === "silent";
    const fragment = { ...request, direct, branch: branch?.id };
    if (await this.#merge(fragment, action, closed)) return "ignore";
    const decision = attention({
      text,
      direct,
      reason: match?.reason,
      promoted: branch?.thread === channel,
      owner: branch?.leader === owner,
      control: action !== "other",
    });
    if (decision === "observe" && branch)
      await this.#paths.record(request, branch.id, { suggestion: !reference });
    if (decision === "ignore" && !branch && action === "other") await observe();
    if (decision !== "answer") return "ignore" as const;
    // A direct greeting or complete question rarely has fragments. Preserve
    // the full window for pings, unfinished requests and ongoing bursts.
    const complete = request.direct && !!text && (local === "reply" || /[?？]$/u.test(text));
    const ids =
      action === "other" && !closed ? await this.#bursts.collect(fragment, complete) : [source];
    if (!ids.length) return "ignore" as const;
    const job: Received = {
      source,
      owner,
      channel,
      parent,
      at,
      phase: "received",
      reference,
      fragments: ids.slice(1),
      implicit: !request.direct,
    };
    if (action === "stop" || action === "amend") job.control = action;
    if (resolved?.kind === "ambiguous") job.ambiguous = true;
    else job.branch = branch?.id ?? source;
    return job;
  }
}

/** Revalidate only the exact gateway event while the access check runs.
 * Never prefetch a fragment, an older quote or an event from a different room.
 */
function sourceRoom(client: Client<true>, job: Received | Ready) {
  const defer = { kind: "defer" } as const;
  if (job.phase !== "received" || job.fragments?.length || Date.now() - job.at > 2500) return defer;
  const room = client.channels.cache.get(job.channel);
  if (
    !room ||
    (room.type !== ChannelType.GuildText && room.type !== ChannelType.PublicThread) ||
    room.guildId !== guildId ||
    (room.type === ChannelType.GuildText ? room.id : room.parentId) !== job.parent
  )
    return defer;
  const original = room.messages.cache.get(job.source);
  if (!original || original.author?.id !== job.owner || original.channelId !== job.channel)
    return defer;
  return { kind: "active", room, original } as const;
}

/** Re-read the original messages. Edits must not replace a queued command or its attachments. */
export async function loadRequest(client: Client<true>, job: Received | Ready) {
  const active = sourceRoom(client, job);
  // A live conversation needs both memberships. Fetch them in the same
  // round trip without adding a bot lookup to greetings or controls.
  const current =
    active.kind === "active" && job.branch
      ? input(active.original, job.parent, client.user.id)
      : undefined;
  const [scope, source, self] = await Promise.all([
    refreshAccess(client, job.channel, job.parent, job.owner),
    active.kind === "active" &&
      Result.tryPromise(() =>
        active.room.messages.fetch({ message: job.source, force: true, cache: false }),
      ),
    current &&
      control(current.text) === "other" &&
      social(current.text).kind === "decide" &&
      active.kind === "active" &&
      Result.tryPromise(() =>
        active.room.guild.members.fetch({ user: client.user.id, force: true }),
      ),
  ]);
  if (scope.isOk() && scope.value !== "ignore" && source && source.isErr())
    return Result.err(source.error);
  return scope.andThenAsync((value) =>
    Result.tryPromise(async () => {
      if (value === "ignore") return value;
      const { room } = value;
      const ids = [job.source, ...(job.fragments ?? [])];
      const reads = [];
      for (const id of ids)
        reads.push(
          id === job.source && source && source.isOk()
            ? Promise.resolve(source.value)
            : room.messages.fetch({ message: id, force: true, cache: false }),
        );
      const messages = await Promise.all(reads);
      const first = messages[0];
      if (
        !first ||
        messages.some(
          (msg, index) =>
            !msg ||
            msg.id !== ids[index] ||
            !!msg.editedTimestamp ||
            msg.author.id !== job.owner ||
            msg.channelId !== room.id ||
            !ordinary(msg),
        )
      )
        return "ignore" as const;
      const inputs = messages.map((msg) => input(msg, job.parent, client.user.id));
      if (job.reference !== inputs[0]?.reference || (!job.implicit && !inputs[0]?.direct))
        return "ignore" as const;
      const text = inputs
        .map((item) => item.text)
        .filter(Boolean)
        .join("\n");
      const files = messages.flatMap((msg) => collectFiles(msg.attachments.values()));
      return {
        ...value,
        message: first,
        inputs,
        text,
        files,
        self: self && self.isOk() ? self.value : undefined,
      };
    }),
  );
}

export type RequestData = Exclude<InferOk<Awaited<ReturnType<typeof loadRequest>>>, "ignore">;
