/**
 * @fileoverview Shared Discord bot and agent wire contract.
 *
 * The bot forwards Discord events and applies the agent's render intents.
 * The agent uses the sender's Discord role IDs to decide which actions to allow.
 * Both sides validate payloads with these schemas, including after queue recovery.
 *
 * Decoders return an InvalidInput with all failing paths. HTTP responses
 * carry explicit error fields because JSON can omit an Error's message.
 */

import { z } from "zod";

import { ConfirmMode, ScheduleActionType } from "./db/enums.ts";
import { UserRole } from "./discord/roles.ts";
import { InvalidInput } from "./errors.ts";
import { discordSnowflake as snowflake, shortId, traceparent } from "./formats.ts";
import { Result } from "./result/index.ts";

/** Discord's own ceiling is 4000 characters for a user message. */
export const MAX_CONTENT_CHARS = 4_000;
/** A scheduled prompt is application-owned and never came from a Discord message. */
export const MAX_SCHEDULE_CONTENT_CHARS = 9_000;
/** Accepted only to drain deliveries queued by an older bot. Never shown to the model. */
const MAX_LEADIN_MESSAGES = 20;
export const MAX_ATTACHMENTS = 10;

export const renderArtifactSchema = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{32}$/u),
  filename: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/u),
  mediaType: z.string().min(1).max(100),
  bytes: z.int().min(1).max(8_000_000),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  description: z.string().max(1000).optional(),
});
export type RenderArtifact = z.output<typeof renderArtifactSchema>;

/** Discord's per-message limits for embeds, in characters across every embed. */
export const MAX_EMBEDS = 10;
const MAX_EMBED_TEXT = 6_000;

const embedUrl = z.url({ protocol: /^https$/u }).max(2_048);

/**
 * Replies follow Discord's field limits and allow only HTTPS links.
 * Discord supplies the video and provider blocks.
 */
export const renderEmbedSchema = z.strictObject({
  title: z.string().min(1).max(256).optional(),
  url: embedUrl.optional(),
  description: z.string().min(1).max(4_096).optional(),
  color: z.int().min(0).max(0xffffff).optional(),
  timestamp: z.iso.datetime({ offset: true }).optional(),
  author: z
    .strictObject({
      name: z.string().min(1).max(256),
      url: embedUrl.optional(),
      icon_url: embedUrl.optional(),
    })
    .optional(),
  thumbnail: z.strictObject({ url: embedUrl }).optional(),
  image: z.strictObject({ url: embedUrl }).optional(),
  fields: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(256),
        value: z.string().min(1).max(1_024),
        inline: z.boolean().optional(),
      }),
    )
    .max(25)
    .optional(),
  footer: z
    .strictObject({ text: z.string().min(1).max(2_048), icon_url: embedUrl.optional() })
    .optional(),
});
export type RenderEmbed = z.output<typeof renderEmbedSchema>;

/** The characters Discord counts toward its 6,000-character budget. */
export function embedTextLength(embed: RenderEmbed): number {
  return [
    embed.title,
    embed.description,
    embed.author?.name,
    embed.footer?.text,
    ...(embed.fields ?? []).flatMap((field) => [field.name, field.value]),
  ].reduce((sum, text) => sum + (text?.length ?? 0), 0);
}

export const renderEmbedsSchema = z
  .array(renderEmbedSchema)
  .max(MAX_EMBEDS)
  .refine(
    (embeds) => embeds.reduce((sum, embed) => sum + embedTextLength(embed), 0) <= MAX_EMBED_TEXT,
    `embeds exceed Discord's ${MAX_EMBED_TEXT}-character limit`,
  );

const principalSchema = z.strictObject({
  userId: snowflake,
  username: z.string().trim().min(1).max(64),
  /** Guild display name, which is what the agent should address the user by. */
  nickname: z.string().trim().min(1).max(64),
  /**
   * Send the current author's roles on every turn. A different user can
   * continue the conversation with different permissions.
   */
  memberRoles: z.array(snowflake).max(64),
});

const channelRefSchema = z.strictObject({
  id: snowflake,
  name: z.string().trim().min(1).max(128),
  /** Used to suppress dashboard mirroring for internal categories. */
  categoryId: snowflake.optional(),
});

const threadRefSchema = z.strictObject({
  id: snowflake,
  parentId: snowflake,
  parentName: z.string().trim().min(1).max(128),
});

const attachmentSchema = z.strictObject({
  url: z.url(),
  filename: z.string().trim().min(1).max(256),
  contentType: z.string().trim().min(1).max(128).optional(),
  size: z.int().nonnegative(),
});

const messageReferenceSchema = z.strictObject({
  messageId: snowflake,
  channelId: snowflake,
});

const replyToSchema = messageReferenceSchema.extend({
  /** Omit the snapshot if Discord denies access to the target. */
  snapshot: z
    .strictObject({
      authorId: snowflake,
      authorName: z.string().trim().min(1).max(64),
      isBot: z.boolean(),
      createdAt: z.iso.datetime(),
      content: z.string().max(MAX_CONTENT_CHARS),
      truncated: z.boolean(),
      attachments: z.array(attachmentSchema).max(MAX_ATTACHMENTS),
      replyTo: messageReferenceSchema.optional(),
    })
    .optional(),
});

/**
 * A Discord turn. `mention` opens a conversation, `followup` continues a live
 * conversation, and `scheduled` is a bot-materialized proactive occurrence.
 */
const messagePayloadSchema = z
  .strictObject({
    kind: z.enum(["mention", "followup", "scheduled"]),
    scheduleId: z.uuid().optional(),
    occurrenceId: shortId.optional(),
    continuationKey: snowflake,
    /** The bot strips its own leading mention before delivery. */
    content: z.string().max(MAX_SCHEDULE_CONTENT_CHARS),
    messageId: snowflake,
    principal: principalSchema,
    channel: channelRefSchema,
    thread: threadRefSchema.optional(),
    attachments: z.array(attachmentSchema).max(MAX_ATTACHMENTS).optional(),
    /** Explicit reply target for this delivery, including follow-ups in an existing session. */
    replyTo: replyToSchema.optional(),
    /** Legacy fields accepted for queued deliveries but excluded from model context. */
    recentMessages: z.array(z.string()).max(MAX_LEADIN_MESSAGES).optional(),
    referencedContext: z.array(z.string()).max(MAX_LEADIN_MESSAGES).optional(),
    /**
     * The bot posts a placeholder immediately. It edits that message as
     * the agent sends updates.
     */
    anchorMessageId: snowflake.optional(),
    /** Originating span retained when Redis recovery performs delivery later. */
    traceparent: traceparent.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.kind !== "scheduled" && value.content.length > MAX_CONTENT_CHARS) {
      ctx.addIssue({
        code: "too_big",
        maximum: MAX_CONTENT_CHARS,
        origin: "string",
        inclusive: true,
        message: `user message content must be at most ${MAX_CONTENT_CHARS} characters`,
        path: ["content"],
      });
    }
    const hasScheduleId = value.scheduleId !== undefined;
    const hasOccurrenceId = value.occurrenceId !== undefined;
    if (
      (value.kind === "scheduled" && (!hasScheduleId || !hasOccurrenceId)) ||
      (value.kind !== "scheduled" && (hasScheduleId || hasOccurrenceId))
    ) {
      ctx.addIssue({
        code: "custom",
        message: "scheduled turns require scheduleId and occurrenceId; other turns forbid them",
        path: ["kind"],
      });
    }
  });

/** Bot-assigned idempotency/fencing epoch for one queue delivery. */
const deliveryPayloadSchema = messagePayloadSchema.extend({
  dispatchId: z.uuid(),
});

const renderInputOptionSchema = z.strictObject({
  /** Opaque: it round-trips through a Discord component id, so it is not trimmed. */
  id: z.string().min(1).max(512),
  label: z.string().trim().min(1).max(256),
  description: z.string().max(1_000).optional(),
  style: z.enum(["primary", "danger", "default"]).optional(),
});

/** Safe, presentation-only projection of one Eve HITL request. */
const renderInputRequestSchema = z
  .strictObject({
    /** Opaque: the bot matches it byte-for-byte against the pending request. */
    requestId: z.string().min(1).max(512),
    recipientUserId: snowflake,
    prompt: z.string().trim().min(1).max(2_000),
    kind: z.enum(["question", "session-limit", "tool-approval"]),
    display: z.enum(["confirmation", "select", "text"]).optional(),
    allowFreeform: z.boolean().optional(),
    toolName: z.string().trim().min(1).max(256).optional(),
    inputPreview: z.string().trim().min(1).max(2_000).optional(),
    options: z.array(renderInputOptionSchema).max(100).optional(),
    /**
     * Read approval policy from storage. Discord component IDs cannot
     * establish the approval mode or the minimum role.
     */
    approvalMode: z.enum(ConfirmMode).exclude(["None"]).optional(),
    approverMinRole: z.enum(UserRole).exclude(["Public"]).optional(),
  })
  .superRefine((request, ctx) => {
    if (request.approvalMode !== undefined && request.kind !== "tool-approval") {
      ctx.addIssue({
        code: "custom",
        path: ["approvalMode"],
        message: "approval policy is only valid for tool approval",
      });
    }
    if ((request.approvalMode === "second-party") !== (request.approverMinRole !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["approverMinRole"],
        message: "second-party approval requires exactly one minimum approver role",
      });
    }
  });

/** Link-free public authorization affordance stored with render intent. */
const renderAuthorizationSchema = z.strictObject({
  id: shortId,
  name: z.string().trim().min(1).max(128),
  recipientUserId: snowflake,
  displayName: z.string().trim().min(1).max(128).optional(),
});

/** A connection challenge must keep credentials out of the URL authority. */
const privateAuthorizationUrl = z
  .url({ protocol: /^https$/u, abort: true })
  .max(2_048)
  .refine((value) => {
    const url = URL.parse(value);
    return url?.username === "" && url.password === "";
  }, "expected an HTTPS URL without embedded credentials");

/** Short-lived private connection challenge, never materialized in public paint. */
const authorizationChallengeSchema = z.strictObject({
  description: z.string().max(1_000),
  url: privateAuthorizationUrl.optional(),
  userCode: z.string().trim().min(1).max(128).optional(),
  /** Provider-supplied and only ever `Date.parse`d, so not narrowed to ISO 8601. */
  expiresAt: z.string().trim().min(1).max(64).optional(),
  instructions: z.string().max(1_000).optional(),
});

/**
 * A component or modal submission resolving one pending human-input request.
 * The bot checks the render revision and intended user first.
 */
const interactionPayloadSchema = z
  .strictObject({
    continuationKey: snowflake,
    interactionId: snowflake,
    dispatchId: z.uuid(),
    renderRevision: z.int().positive(),
    requestId: z.string().min(1).max(512),
    /** Immutable policy target recovered by the bot from the Redis render target. */
    authChannelId: snowflake,
    authThreadId: snowflake.optional(),
    /** Opaque: it must equal the option id the render intent published. */
    optionId: z.string().min(1).max(512).optional(),
    freeform: z.string().trim().min(1).max(MAX_CONTENT_CHARS).optional(),
    principal: principalSchema,
    /** Current requester roles re-fetched by the bot for a second-party decision. */
    approvalRequester: z
      .strictObject({ userId: snowflake, memberRoles: z.array(snowflake).max(64) })
      .optional(),
    traceparent: traceparent.optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.optionId === undefined) === (value.freeform === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["optionId"],
        message: "exactly one option or freeform response is required",
      });
    }
    if (
      value.approvalRequester !== undefined &&
      value.approvalRequester.userId === value.principal.userId
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["approvalRequester", "userId"],
        message: "second-party approver must differ from requester",
      });
    }
  });

/** Retires the session so the next message starts fresh. */
const resetPayloadSchema = z.strictObject({
  continuationKey: snowflake,
  reason: z.string().trim().min(1).max(256),
  principal: principalSchema,
});

/**
 * The bot asks the agent to stop an active turn so the queue can advance.
 * The queue already holds the new message, which cannot reach the agent until
 * the current turn releases the conversation.
 */
const steerRequestPayloadSchema = z.strictObject({
  continuationKey: snowflake,
});

/** The active and idle cancellation tests cover this engine release. */
export const EXACT_TURN_RUNTIME = "eve-1.30.0";

/** Bind the request to the original task and the exact Discord card the member clicked. */
export const cancelRequestPayloadSchema = z.strictObject({
  continuationKey: snowflake,
  dispatchId: z.uuid(),
  sessionId: z.string().min(1).max(128),
  eveTurnId: z.string().min(1).max(128),
  renderRevision: z.int().positive(),
  anchorMessageId: snowflake,
  channelId: snowflake,
  interactionId: snowflake,
  principal: principalSchema,
});

/** An admission receipt cannot claim the turn actually stopped. */
export const cancelResponseSchema = z.object({
  ok: z.literal(true),
  status: z.enum(["accepted", "no-active-turn", "stale", "unsupported", "busy"]),
});

/** The bot sends this request after it records the reset in the queue. */
const resetRequestPayloadSchema = z.strictObject({
  ...resetPayloadSchema.shape,
  resetId: z.uuid(),
});

/**
 * The agent signals when the bot can advance its queue. The bot first applies
 * the corresponding render intent from Redis, then releases the next turn.
 */
const parkedPayloadSchema = z.strictObject({
  continuationKey: snowflake,
  /** Opaque Eve handles, compared for equality by the Redis transitions. */
  sessionId: z.string().min(1).max(128),
  /** Discord user message for the exact turn that parked. */
  messageId: snowflake,
  /** Distinguishes retries of the same Discord message. */
  dispatchId: z.uuid(),
  /** Eve turn that emitted the waiting boundary. */
  eveTurnId: z.string().min(1).max(128),
});

/** Immutable bot-authored Discord target for a queued delivery. */
const renderTargetSchema = z.strictObject({
  dispatchId: z.uuid(),
  continuationKey: snowflake,
  messageId: snowflake,
  channelId: snowflake,
  /** Parent/thread pair used for Eve auth refresh after a HITL response. */
  authChannelId: snowflake,
  authThreadId: snowflake.optional(),
  requesterUserId: snowflake,
  anchorMessageId: snowflake.optional(),
  replyToMessageId: snowflake.optional(),
});

/** Latest desired Discord presentation for one delivery. */
const renderIntentSchema = z.strictObject({
  artifacts: z.array(renderArtifactSchema).max(10).optional(),
  /** Rich cards shown under the final reply, such as a Commit Overflow project. */
  embeds: renderEmbedsSchema.optional(),
  dispatchId: z.uuid(),
  continuationKey: snowflake,
  messageId: snowflake,
  sessionId: z.string().min(1).max(128),
  eveTurnId: z.string().min(1).max(128),
  revision: z.int().positive(),
  phase: z.enum(["streaming", "completed", "cancelled", "failed"]),
  text: z.string().max(12_000),
  activity: z.string().max(1_000),
  footer: z.string().max(2_000).optional(),
  /** Eve span that authored this desired state, retained through Redis recovery. */
  traceparent: traceparent.optional(),
  /**
   * The agent records the time it wrote this revision. Use it with
   * traceparent to compare stream events with Discord updates after recovery.
   */
  authoredAt: z.iso.datetime().optional(),
  inputRequests: z.array(renderInputRequestSchema).max(1).optional(),
  authorizations: z.array(renderAuthorizationSchema).max(5).optional(),
});

/** Agent → bot low-latency wakeup. Redis remains the durable source of truth. */
const renderWakePayloadSchema = z.strictObject({
  dispatchId: z.uuid(),
});

/** Agent-owned desired state for one stable scheduled occurrence. */
const scheduledFirePayloadSchema = z.strictObject({
  scheduleId: z.uuid(),
  occurrenceId: shortId,
  ownerId: snowflake,
  channelId: snowflake,
  description: z.string().trim().min(1).max(256),
  actionType: z.enum(ScheduleActionType),
  prompt: z.string().trim().min(1).max(8_000),
  /** Use the roles from schedule creation only if Discord cannot return current roles. */
  memberRoles: z.array(snowflake).max(64).optional(),
  /** Originating schedule span, retained if bot admission retries later. */
  traceparent: traceparent.optional(),
  /** One-based delivery attempt, used only for accurate user-visible remediation. */
  attemptNumber: z.int().min(1).max(100),
  /** True when the scheduler plans no further automatic retries. */
  finalAttempt: z.boolean(),
  scheduledFor: z.iso.datetime({ offset: true }),
});

export type Principal = z.output<typeof principalSchema>;
export type ChannelRef = z.output<typeof channelRefSchema>;
export type ThreadRef = z.output<typeof threadRefSchema>;
export type MessagePayload = z.output<typeof messagePayloadSchema>;
export type DeliveryPayload = z.output<typeof deliveryPayloadSchema>;
export type InteractionPayload = z.output<typeof interactionPayloadSchema>;
export type RenderInputOption = z.output<typeof renderInputOptionSchema>;
export type RenderInputRequest = z.output<typeof renderInputRequestSchema>;
export type RenderAuthorization = z.output<typeof renderAuthorizationSchema>;
export type AuthorizationChallenge = z.output<typeof authorizationChallengeSchema>;
export type ResetPayload = z.output<typeof resetPayloadSchema>;
export type ResetRequestPayload = z.output<typeof resetRequestPayloadSchema>;
export type SteerRequestPayload = z.output<typeof steerRequestPayloadSchema>;
export type CancelRequestPayload = z.output<typeof cancelRequestPayloadSchema>;
export type CancelResponse = z.output<typeof cancelResponseSchema>;
export type ParkedPayload = z.output<typeof parkedPayloadSchema>;
export type RenderTarget = z.output<typeof renderTargetSchema>;
export type RenderIntent = z.output<typeof renderIntentSchema>;
type RenderWakePayload = z.output<typeof renderWakePayloadSchema>;
export type ScheduledFirePayload = z.output<typeof scheduledFirePayloadSchema>;

/**
 * The agent acknowledges a turn or returns an error tag and message.
 * Accept extra response fields so older bots can read acknowledgements
 * during a rolling upgrade. Durable payloads use strict schemas.
 */
export const wireResponseSchema = z
  .discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      sessionId: z.string().min(1),
      continuationToken: z.string().min(1),
    }),
    z.object({ ok: z.literal(false), tag: z.string(), message: z.string() }),
  ])
  .readonly();

export type WireResponse = z.output<typeof wireResponseSchema>;

/** What `WIRE_ROUTES.streamToken` answers with. */
export const streamTokenSchema = z.object({ token: z.string().min(1).max(4_096) }).readonly();

/** Validate the agent's short-lived credential before the bot opens a stream. */
export function decodeStreamToken(
  input: unknown,
): Result<z.output<typeof streamTokenSchema>, InvalidInput> {
  return decode(streamTokenSchema, "stream token", input);
}

/**
 * The agent mounts custom Discord routes at these exact paths.
 * Only Eve's built-in channel uses the /eve/v1 prefix.
 */
export const WIRE_ROUTES = {
  welcome: "/discord/welcome",
  artifact: "/discord/artifact",
  message: "/discord/message",
  interaction: "/discord/interaction",
  reset: "/discord/reset",
  steer: "/discord/steer",
  cancel: "/discord/cancel",
  /**
   * Only the agent has a Vercel identity. The bot requests a credential
   * for each connection because a session can outlive its token.
   */
  streamToken: "/discord/stream-token",
} as const;

/** The bot's own internal route, called only by the agent. */
export const BOT_ROUTES = {
  parked: "/internal/agent/parked",
  render: "/internal/agent/render",
  scheduled: "/internal/agent/scheduled",
  health: "/health",
} as const;

function decode<S extends z.ZodType>(
  schema: S,
  subject: string,
  input: unknown,
): Result<z.output<S>, InvalidInput> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return Result.ok(parsed.data);

  // Return all failing paths so callers can fix the payload in one pass.
  const issues = parsed.error.issues.map((failure) => {
    const path = failure.path.join(".");
    return path === "" ? failure.message : `${path}: ${failure.message}`;
  });
  return Result.err(new InvalidInput({ subject, issues }));
}

/** Check the delivery ID and the content and scheduling rules for this turn. */
export function decodeDeliveryPayload(input: unknown): Result<DeliveryPayload, InvalidInput> {
  return decode(deliveryPayloadSchema, "delivery payload", input);
}

/** Require one answer and a distinct approver for second-party decisions. */
export function decodeInteractionPayload(input: unknown): Result<InteractionPayload, InvalidInput> {
  return decode(interactionPayloadSchema, "interaction payload", input);
}

/** Require a reset ID so the agent can recognize retries. */
export function decodeResetRequestPayload(
  input: unknown,
): Result<ResetRequestPayload, InvalidInput> {
  return decode(resetRequestPayloadSchema, "reset request payload", input);
}

/** Accept only the conversation key when interrupting an active turn. */
export function decodeSteerRequestPayload(
  input: unknown,
): Result<SteerRequestPayload, InvalidInput> {
  return decode(steerRequestPayloadSchema, "steer request payload", input);
}

/** Reject partial or channel-wide stop requests before looking up a session. */
export function decodeCancelRequestPayload(
  input: unknown,
): Result<CancelRequestPayload, InvalidInput> {
  return decode(cancelRequestPayloadSchema, "cancel request", input);
}

/** Require the delivery and Eve turn IDs before the bot can advance the queue. */
export function decodeParkedPayload(input: unknown): Result<ParkedPayload, InvalidInput> {
  return decode(parkedPayloadSchema, "parked payload", input);
}

/** Validate a private connection challenge before sending it to the recipient. */
export function decodeAuthorizationChallenge(
  input: unknown,
): Result<AuthorizationChallenge, InvalidInput> {
  return decode(authorizationChallengeSchema, "authorization challenge", input);
}

/** Validate the bot's Discord destination and authorization scope after recovery. */
export function decodeRenderTarget(input: unknown): Result<RenderTarget, InvalidInput> {
  return decode(renderTargetSchema, "render target", input);
}

/** Check a render revision and its Discord limits before applying it. */
export function decodeRenderIntent(input: unknown): Result<RenderIntent, InvalidInput> {
  return decode(renderIntentSchema, "render intent", input);
}

/** Accept only a dispatch ID so the bot reads the latest intent from Redis. */
export function decodeRenderWakePayload(input: unknown): Result<RenderWakePayload, InvalidInput> {
  return decode(renderWakePayloadSchema, "render wake payload", input);
}

/** Check the occurrence ID, retry metadata and action before queue admission. */
export function decodeScheduledFirePayload(
  input: unknown,
): Result<ScheduledFirePayload, InvalidInput> {
  return decode(scheduledFirePayloadSchema, "scheduled fire payload", input);
}

/**
 * The session address for a turn. Thread first so two threads in one channel do
 * not share a conversation.
 */
export function continuationKeyFor(input: {
  readonly channelId: string;
  readonly threadId?: string;
}): string {
  return input.threadId ?? input.channelId;
}
