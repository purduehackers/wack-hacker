/** @fileoverview Decide whether to listen, remember a reply edge or admit one speaker's request. */
import { Result, type InferOk } from "better-result";
import {
  ChannelType,
  type Client,
  type Message,
  MessageReferenceType,
  PermissionFlagsBits,
} from "discord.js";

import { guildId } from "../shared/access.ts";
import { collectFiles } from "../shared/attachments.ts";
import { attention, Bursts } from "./attention.ts";
import { control } from "./controls.ts";
import { modes } from "./features.ts";
import type { Input, Relationships } from "./relationships.ts";
import { needsWork, social } from "./route.ts";
import type { Settings } from "./settings.ts";
import type { Ready, Received } from "./work.ts";

/** Only an actual mention or a direct reply to this bot can activate a new conversation. */
export function addressed(content: string, bot: string, mentioned: boolean, replyAuthor?: string) {
  if (replyAuthor === bot) return true;
  const direct = content.trimStart();
  return mentioned && (direct.startsWith("<@" + bot + ">") || direct.startsWith("<@!" + bot + ">"));
}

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

/** Shadow mode observes only local decisions. It cannot send messages or start a model call. */
function preview(flags: ReturnType<typeof modes>, request: Input) {
  const values = Object.values(flags);
  if (values.includes("shadow") && request.direct)
    console.info("Discord shadow", {
      features: Object.keys(flags).filter((key) => Reflect.get(flags, key) === "shadow"),
      route: needsWork(request.text) ? "work" : social(request.text).kind,
      control: control(request.text),
    });
  return !values.includes("live");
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
    if (!parent || !this.#config.DISCORD_CHANNEL_IDS.includes(parent)) return "ignore" as const;
    const request = input(message, parent, this.#config.DISCORD_BOT_CLIENT_ID);
    const flags = modes(this.#config.WACK_CONVERSATION, parent);
    if (preview(flags, request)) return "ignore" as const;
    if (
      !request.direct &&
      (message.mentions.users.some((user) => user.id !== message.mentions.repliedUser?.id) ||
        /^(?:[>!/`]|<@|@everyone|@here)/iu.test(request.text))
    )
      return "ignore" as const;
    return this.#select(request, flags, () => observe?.(message));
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
    flags: ReturnType<typeof modes>,
    observe: () => Promise<void> | undefined,
  ): Promise<Received | "ignore"> {
    const { parent } = request;
    const resolved = flags.context === "live" ? await this.#paths.resolve(request) : undefined;
    const match = resolved?.kind === "match" ? resolved : undefined;
    const { channel, owner, reference, source, at, text } = request;
    const branch = match?.branch;
    const reply = branch?.refs.some((ref) => ref.bot && ref.source === reference);
    const direct = request.direct || !!reply;
    const action = control(text);
    const closed = social(text).kind === "silent";
    const fragment = { ...request, direct, branch: branch?.id };
    if (flags.grouping === "live" && (await this.#merge(fragment, action, closed))) return "ignore";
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
    if (decision !== "answer" || (!direct && action === "other" && flags.social !== "live"))
      return "ignore" as const;
    if (action !== "other" && flags.followups !== "live") return "ignore" as const;
    const ids =
      flags.grouping === "live" && action === "other" && !closed
        ? await this.#bursts.collect(fragment)
        : [source];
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
    else if (flags.context === "live") job.branch = branch?.id ?? source;
    return job;
  }
}

/** Discord resolves thread permissions through the cached parent. Refresh it before each decision. */
export async function refreshAccess(
  client: Client<true>,
  channel: string,
  parent: string,
  owner: string,
) {
  return Result.tryPromise(async () => {
    const checkedAt = Date.now();
    const directory = client.channels.fetch(parent, { force: true });
    const lookup = { user: owner, force: true };
    const [home, room, current] = await Promise.all([
      directory,
      channel === parent ? directory : client.channels.fetch(channel, { force: true }),
      client.guilds.cache.get(guildId)?.members.fetch(lookup),
    ]);
    if (home?.id !== parent || home.type !== ChannelType.GuildText || home.guildId !== guildId)
      return "ignore" as const;
    if (
      room?.id !== channel ||
      !(
        room === home ||
        (room.type === ChannelType.PublicThread &&
          room.parentId === parent &&
          room.guildId === guildId)
      )
    )
      return "ignore" as const;
    const member = current ?? (await home.guild.members.fetch(lookup));
    if (member.id !== owner || !home.permissionsFor(member).has(PermissionFlagsBits.ViewChannel))
      return "ignore" as const;
    return { home, room, member, checkedAt };
  });
}

/** Delivery needs a fresh destination and member even after a successful intake check. */
export async function access(client: Client<true>, channel: string, parent: string, owner: string) {
  const result = await refreshAccess(client, channel, parent, owner);
  return result.map((scope) =>
    scope === "ignore" ? scope : { room: scope.room, member: scope.member },
  );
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
  return { kind: "active", room } as const;
}

/** Re-read the original messages. Edits must not replace a queued command or its attachments. */
export async function loadRequest(client: Client<true>, job: Received | Ready) {
  const active = sourceRoom(client, job);
  const [scope, source] = await Promise.all([
    refreshAccess(client, job.channel, job.parent, job.owner),
    active.kind === "active" &&
      Result.tryPromise(() =>
        active.room.messages.fetch({ message: job.source, force: true, cache: false }),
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
      return { ...value, message: first, inputs, text, files };
    }),
  );
}

export type RequestData = Exclude<InferOk<Awaited<ReturnType<typeof loadRequest>>>, "ignore">;
