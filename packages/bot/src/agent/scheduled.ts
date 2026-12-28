/**
 * @fileoverview Admit scheduled Discord messages and agent turns.
 * Each occurrence reuses its message nonces so retries can recover a lost response.
 * Check the owner's current roles before submitting work to the agent.
 */

import { DiscordAPIError } from "@discordjs/rest";
import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { messageOf, NotFound, Transient, type KnownError } from "@repo/shared/errors";
import { continuationKeyFor } from "@repo/shared/wire";
import type {
  ChannelRef,
  MessagePayload,
  Principal,
  ScheduledFirePayload,
  ThreadRef,
} from "@repo/shared/wire";
import { Result } from "better-result";
import { RESTJSONErrorCodes } from "discord-api-types/v10";
import type {
  Client,
  Guild,
  GuildBasedChannel,
  GuildMember,
  Message,
  SendableChannels,
} from "discord.js";
import { z } from "zod";

import type { AgentError } from "./client.ts";

const PLACEHOLDER = "> Scheduled task is starting…";
interface ScheduledFireDeps {
  readonly client: Client;
}

type Submit = (turn: MessagePayload) => Promise<Result<void, AgentError>>;
type Destination = GuildBasedChannel & SendableChannels;

export interface ScheduledDiscordAdapter {
  admit(payload: ScheduledFirePayload, submit: Submit): Promise<Result<void, KnownError>>;
}

/** Some gateway events omit the channel name despite the discord.js type. */
const channelNameSchema = z.string().min(1);

function channelRef(channel: GuildBasedChannel): ChannelRef {
  const name = channelNameSchema.safeParse(channel.name).data ?? "unknown";
  const ref = { id: channel.id, name };
  return channel.parentId === null ? ref : { ...ref, categoryId: channel.parentId };
}

function principalOf(member: GuildMember, guildId: string): Principal {
  return {
    userId: member.id,
    username: member.user.username,
    nickname: member.displayName,
    memberRoles: [...member.roles.cache.keys()].filter((roleId) => roleId !== guildId),
  };
}

interface ResolvedScheduleOwner {
  readonly principal: Principal;
  readonly warning?: string;
}

function snapshotPrincipal(
  payload: ScheduledFirePayload,
  memberRoles: readonly string[],
): Principal {
  return {
    userId: payload.ownerId,
    username: payload.ownerId,
    nickname: payload.ownerId,
    memberRoles: [...memberRoles],
  };
}

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/** Node and undici hang a string `code` off the transport error they throw. */
const codedCauseSchema = z.looseObject({ code: z.string() });

function errorCode(cause: unknown): string | undefined {
  return codedCauseSchema.safeParse(cause).data?.code;
}

/** Only an explicit transport outage permits a retry with the original roles. */
function isTransientDiscordFailure(cause: unknown): boolean {
  if (cause instanceof DiscordAPIError) return cause.status === 429 || cause.status >= 500;
  if (cause instanceof DOMException) {
    return cause.name === "AbortError" || cause.name === "TimeoutError";
  }
  return (
    cause instanceof TypeError &&
    cause.cause !== undefined &&
    TRANSIENT_NETWORK_CODES.has(errorCode(cause.cause) ?? "")
  );
}

function scheduleFailure(cause: unknown): Transient {
  return new Transient({ operation: "admit scheduled Discord task", detail: messageOf(cause) });
}

async function resolveScheduleOwner(
  guild: Guild,
  payload: ScheduledFirePayload,
): Promise<Result<ResolvedScheduleOwner, Transient>> {
  const member = await Result.tryPromise(() =>
    guild.members.fetch({ user: payload.ownerId, force: true }),
  );
  if (Result.isOk(member)) return Result.ok({ principal: principalOf(member.value, guild.id) });
  const { cause } = member.error;
  if (
    cause instanceof DiscordAPIError &&
    (cause.code === RESTJSONErrorCodes.UnknownMember || cause.status === 404)
  ) {
    return Result.ok({
      principal: snapshotPrincipal(payload, []),
      warning: "The schedule creator left the server. This run has public access only.",
    });
  }
  if (isTransientDiscordFailure(cause) && payload.memberRoles !== undefined) {
    return Result.ok({
      principal: snapshotPrincipal(payload, payload.memberRoles),
      warning:
        "Discord could not confirm current roles. This run uses the roles from schedule creation.",
    });
  }
  return Result.err(scheduleFailure(cause));
}

interface ChannelRefs {
  readonly channel: ChannelRef;
  readonly thread?: ThreadRef;
}

async function channelRefs(
  destination: GuildBasedChannel,
): Promise<Result<ChannelRefs, KnownError>> {
  if (!destination.isThread()) return Result.ok({ channel: channelRef(destination) });

  const parentId = destination.parentId;
  if (parentId === null) {
    return Result.err(new NotFound({ kind: "parent of scheduled thread", id: destination.id }));
  }
  const parent = await Result.tryPromise({
    try: async () =>
      destination.parent ?? destination.guild.channels.fetch(parentId, { force: true }),
    catch: scheduleFailure,
  });
  if (Result.isError(parent)) return parent;
  if (parent.value === null) {
    return Result.err(new NotFound({ kind: "scheduled parent channel", id: parentId }));
  }
  const channel = channelRef(parent.value);
  return Result.ok({
    channel,
    thread: { id: destination.id, parentId: channel.id, parentName: channel.name },
  });
}

function scheduledPrompt(payload: ScheduledFirePayload): string {
  return [
    `Scheduled task: ${payload.description}`,
    `Occurrence: ${payload.occurrenceId}`,
    `Scheduled for: ${payload.scheduledFor}`,
    "Carry out the creator's task now and report the result in this Discord destination.",
    payload.prompt,
  ].join("\n\n");
}

function scheduledFailureMessage(payload: ScheduledFirePayload): string {
  return payload.finalAttempt
    ? "⚠️ This scheduled task could not start after its final automatic attempt. Ask me to list scheduled tasks, then cancel or replace it after fixing its destination or permissions."
    : "⚠️ This scheduled task could not start. It will retry automatically. Ask me to list scheduled tasks if the problem continues.";
}

/** Reuse the same Discord message when an acknowledged POST loses its response. */
function post(destination: Destination, content: string, nonce: string): Promise<Message> {
  return destination.send({ content, nonce, enforceNonce: true, allowedMentions: { parse: [] } });
}

async function showFailure(
  destination: Destination,
  payload: ScheduledFirePayload,
  placeholder: Message | undefined,
): Promise<void> {
  const message = scheduledFailureMessage(payload);
  const updated = await Result.tryPromise(async () => {
    const notice = placeholder ?? (await post(destination, message, `f:${payload.occurrenceId}`));
    // A retry can reuse an earlier failure notice. Refresh its final-attempt status.
    await notice.edit(message);
  });
  if (Result.isError(updated)) {
    console.warn("could not show scheduled task remediation", updated.error);
  }
}

async function admitTurn(
  destination: Destination,
  payload: ScheduledFirePayload,
  submit: Submit,
): Promise<Result<void, KnownError>> {
  let placeholder: Message | undefined;
  const attempt = await Result.tryPromise({
    try: async (): Promise<Result<void, KnownError>> => {
      const owner = await resolveScheduleOwner(destination.guild, payload);
      if (Result.isError(owner)) return owner;
      const { principal, warning } = owner.value;
      if (warning !== undefined) {
        await post(destination, `-# ⚠️ ${warning}`, `w:${payload.occurrenceId}`);
      }

      placeholder = await post(destination, PLACEHOLDER, `s:${payload.occurrenceId}`);
      // The previous attempt may have left a failure notice on this anchor.
      if (payload.attemptNumber > 1) await placeholder.edit(PLACEHOLDER);

      const refs = await channelRefs(destination);
      if (Result.isError(refs)) return refs;
      const { channel, thread } = refs.value;
      const address = thread
        ? { channelId: channel.id, threadId: thread.id }
        : { channelId: channel.id };
      return submit({
        kind: "scheduled",
        scheduleId: payload.scheduleId,
        occurrenceId: payload.occurrenceId,
        continuationKey: continuationKeyFor(address),
        content: scheduledPrompt(payload),
        messageId: placeholder.id,
        anchorMessageId: placeholder.id,
        principal,
        ...refs.value,
        traceparent: payload.traceparent,
      });
    },
    catch: scheduleFailure,
  });
  const result = Result.flatten(attempt);
  if (Result.isError(result)) await showFailure(destination, payload, placeholder);
  return result;
}

async function admitOccurrence(
  deps: ScheduledFireDeps,
  payload: ScheduledFirePayload,
  submit: Submit,
): Promise<Result<void, KnownError>> {
  const guild = deps.client.guilds.cache.get(DISCORD_GUILD_ID);
  if (guild === undefined || !deps.client.isReady()) {
    return Result.err(
      new Transient({
        operation: "admit scheduled Discord task",
        detail: "Discord gateway is not ready",
      }),
    );
  }

  const fetched = await Result.tryPromise({
    try: () => guild.channels.fetch(payload.channelId, { force: true }),
    catch: scheduleFailure,
  });
  if (Result.isError(fetched)) return fetched;
  const destination = fetched.value;
  if (destination === null || !destination.isSendable()) {
    return Result.err(
      new NotFound({ kind: "sendable scheduled destination", id: payload.channelId }),
    );
  }

  if (payload.actionType === "message") {
    return Result.tryPromise({
      try: async () => {
        await post(destination, payload.prompt, `m:${payload.occurrenceId}`);
      },
      catch: scheduleFailure,
    });
  }
  return admitTurn(destination, payload, submit);
}

/** Deliver scheduled messages directly or submit the scheduled prompt for agent processing. */
export function createScheduledDiscordAdapter(deps: ScheduledFireDeps): ScheduledDiscordAdapter {
  return {
    admit: (payload, submit) => admitOccurrence(deps, payload, submit),
  };
}
