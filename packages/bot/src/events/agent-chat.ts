/**
 * @fileoverview Open a conversation on mention and close it on a checkmark reaction.
 *
 * The gateway chooses a thread and sends the user's context to the agent.
 * The renderer's message index identifies the replies that can end a conversation.
 */

import { RECOVERY_FOOTER, RECOVERY_TEXT } from "@repo/shared/conversations";
import { DISCORD_GUILD_ID, roleAtLeast, roleFromMemberRoles, UserRole } from "@repo/shared/discord";
import { continuationKeyFor } from "@repo/shared/wire";
import type { MessagePayload, Principal } from "@repo/shared/wire";
import { Result } from "better-result";
import type { AnyThreadChannel, Message, SendableChannels } from "discord.js";

import { attachmentsOf, fetchReplyTo } from "../agent/message-context.ts";
import type { TurnMessageReader } from "../agent/turn-messages.ts";
import type { ReactorLike } from "../framework/events.ts";
import { defineEvent } from "../framework/events.ts";
import { activeTraceparent } from "../framework/observability.ts";
import type { ConversationFlow } from "../utils/conversation/index.ts";
import { stripBotMention } from "../utils/mention.ts";

/** Shown until the agent's first tokens replace it. */
const PLACEHOLDER = "> Thinking...";

const DELIVERY_FAILURE_NOTICE = `${RECOVERY_TEXT}\n\n${RECOVERY_FOOTER}`;

/** Reserve room in Discord's 100 characters for the author's name and separator. */
const MAX_THREAD_NAME_CHARS = 54;

/** Threads close themselves after an hour of quiet. */
const THREAD_ARCHIVE_MINUTES = 60;

/** What the bot says when mentioned with nothing else. */
const EMPTY_MENTION_REPLY = "Hey! What can I help you with?";

/**
 * Send the speaker's raw role IDs on every turn. The agent determines access
 * for the current speaker, even if someone else started the thread.
 */
function principalOf(message: Message): Principal {
  return {
    userId: message.author.id,
    username: message.author.username,
    nickname: message.member?.displayName ?? message.author.username,
    memberRoles: [...(message.member?.roles.cache.keys() ?? [])].filter(
      // Discord models @everyone as a role whose id is the guild id. It tells
      // us nothing and would appear on every principal.
      (roleId) => roleId !== DISCORD_GUILD_ID,
    ),
  };
}

/**
 * A reaction lacks guild roles. If Discord cannot supply them, give the
 * person the lowest access tier.
 */
async function principalOfReactor(
  user: ReactorLike,
  message: Pick<Message, "guild">,
): Promise<Principal> {
  // A partial user carries no username, so the snowflake is the only name
  // available until the member fetch below fills it in.
  const username = user.username ?? "";
  const name = username === "" ? user.id : username;
  const guild = message.guild;
  const member = guild
    ? (await Result.tryPromise(() => guild.members.fetch(user.id))).unwrapOr(undefined)
    : undefined;

  return {
    userId: user.id,
    username: name,
    nickname: member?.displayName ?? name,
    memberRoles: [...(member?.roles.cache.keys() ?? [])].filter(
      (roleId) => roleId !== DISCORD_GUILD_ID,
    ),
  };
}

/** Keep the request in its original channel if Discord refuses thread creation. */
async function openThread(message: Message, content: string) {
  const name =
    `${message.member?.displayName ?? message.author.username} — ${content.slice(0, MAX_THREAD_NAME_CHARS)}`.trim();

  const created = await Result.tryPromise(() =>
    message.startThread({ name, autoArchiveDuration: THREAD_ARCHIVE_MINUTES }),
  );
  return created.unwrapOr(message.channel);
}

export interface AgentChatDeps {
  readonly agent: ConversationFlow;
}

export interface ConversationDoneDeps extends AgentChatDeps {
  readonly turnMessages: TurnMessageReader;
}

/**
 * Start a turn before ordinary message handlers run. They use
 * `ctx.isBotMention` to avoid competing for the same message.
 */
export function agentChat(deps: AgentChatDeps) {
  return defineEvent({
    name: "agent-chat",
    kind: "mention",
    dedupKey: (message) => message.id,
    handle: async (message, context) => {
      const prompt = stripBotMention(message.content, context.botUserId);

      // A bare mention is a greeting, not a request. Answering directly costs
      // nothing and avoids spinning up a session to say hello.
      const attachments = attachmentsOf(message);
      if (prompt === "" && attachments.length === 0) {
        await Result.tryPromise(() => message.reply(EMPTY_MENTION_REPLY));
        return Result.ok(undefined);
      }

      const inThread = message.channel.isThread();

      // Fetch the reply while opening the thread.
      const [target, replyTo] = await Promise.all([
        inThread ? message.channel : openThread(message, prompt),
        fetchReplyTo(message),
      ]);

      const traceparent = activeTraceparent();

      // Acknowledge the request before waiting for agent admission.
      const placeholder = target.isSendable()
        ? await postPlaceholder(target, message.id)
        : undefined;

      const payload: MessagePayload = {
        kind: inThread ? "followup" : "mention",
        continuationKey: continuationKeyFor(
          target.isThread()
            ? { channelId: message.channelId, threadId: target.id }
            : { channelId: message.channelId },
        ),
        content: prompt,
        messageId: message.id,
        principal: principalOf(message),
        channel: channelRefOf(message),
      };
      if (target.isThread()) {
        // A thread can still carry turns if its parent leaves the Discord cache.
        const parent = inThread ? target.parent : message.channel;
        if (parent)
          payload.thread = { id: target.id, parentId: parent.id, parentName: nameOf(parent) };
      }
      if (attachments.length) payload.attachments = attachments;
      if (replyTo) payload.replyTo = replyTo;
      if (placeholder) payload.anchorMessageId = placeholder.id;
      if (traceparent) payload.traceparent = traceparent;

      const submitted = await deps.agent.submit(payload);
      if (Result.isError(submitted) && placeholder !== undefined) {
        await Result.tryPromise(() => placeholder.edit(DELIVERY_FAILURE_NOTICE));
      }
      return submitted;
    },
  });
}

/** Reuse the renderer's nonce to avoid duplicate replies after a lost acknowledgement. */
async function postPlaceholder(target: SendableChannels, sourceMessageId: string) {
  const posted = await Result.tryPromise<Message>(() =>
    target.send({
      content: PLACEHOLDER,
      nonce: `${sourceMessageId}:0`,
      enforceNonce: true,
      allowedMentions: { parse: [] },
    }),
  );
  return posted.unwrapOr(undefined);
}

/** A channel reference can identify the host channel or a thread parent. */
type NameableChannel = Message["channel"] | NonNullable<AnyThreadChannel["parent"]>;

/**
 * The wire schema requires a name even when a DM has none.
 */
function nameOf(channel: NameableChannel): string {
  const name = ("name" in channel ? channel.name : undefined) ?? "";
  return name === "" ? "unknown" : name;
}

/** A channel's category, or undefined when it has none or cannot have one. */
function categoryOf(channel: NameableChannel): string | undefined {
  const parentId = "parentId" in channel ? channel.parentId : undefined;
  return parentId ?? undefined;
}

function channelRefOf(message: Message): MessagePayload["channel"] {
  const channel = message.channel;
  // The agent uses the parent channel to decide whether it can mirror a reply.
  const source = channel.isThread() ? (channel.parent ?? undefined) : channel;
  if (source === undefined) return { id: message.channelId, name: "unknown" };

  const ref = { id: source.id, name: nameOf(source) };
  const categoryId = categoryOf(source);
  return categoryId === undefined ? ref : { ...ref, categoryId };
}

interface ConversationResetInput {
  readonly continuationKey: string;
  readonly requesterUserId: string;
  readonly principal: Principal;
}

/** Only the original requester or a current organizer may end a conversation. */
async function resetConversationForPrincipal(
  agent: Pick<ConversationFlow, "reset">,
  input: ConversationResetInput,
) {
  if (
    input.principal.userId !== input.requesterUserId &&
    !roleAtLeast(roleFromMemberRoles(input.principal.memberRoles), UserRole.Organizer)
  ) {
    return Result.ok(undefined);
  }
  return agent.reset({
    continuationKey: input.continuationKey,
    reason: `ended by ${input.principal.username} with ✅`,
    principal: input.principal,
  });
}

/**
 * A checkmark on an agent reply ends its conversation. Ignore the bot's
 * own checkmarks on Hack Night uploads.
 */
export function conversationDone(deps: ConversationDoneDeps) {
  return defineEvent({
    name: "conversation-done",
    kind: "reactionAdd",
    dedupKey: ({ reaction, user }) =>
      `${reaction.message.id}:${user.id}:${reaction.emoji.id ?? reaction.emoji.name ?? "unknown"}`,
    handle: async ({ reaction, user }, context) => {
      if (reaction.emoji.name !== "✅") return Result.ok(undefined);
      if (user.id === context.botUserId) return Result.ok(undefined);

      // The renderer index is the sole proof this is an agent reply. This works
      // for partials and prevents ✅ on unrelated bot output from resetting Eve.
      const turn = await deps.turnMessages.get(reaction.message.id);
      if (turn === undefined) return Result.ok(undefined);

      // The principal is whoever reacted, not the bot-authored message. Only
      // the original requester or a freshly resolved organizer may reset it.
      const principal = await principalOfReactor(user, reaction.message);
      return resetConversationForPrincipal(deps.agent, {
        continuationKey: reaction.message.channelId,
        requesterUserId: turn.requesterUserId,
        principal,
      });
    },
  });
}
