/** @fileoverview Keep public badge status separate from private workshop access. */

import { Result } from "better-result";
import { z } from "zod";

import {
  InvalidInput,
  RecoveryRequired,
  Transient,
  UpstreamError,
} from "../../shared/core/errors.ts";
import type { KnownError } from "../../shared/core/errors.ts";
import { discordSnowflake } from "../../shared/core/formats.ts";
import { jsonCodec } from "../../shared/core/json.ts";
import { previewArchive, previewChannel, previewOrigin } from "./preview.ts";

const contextSchema = z.object({
  threadId: discordSnowflake,
  userId: discordSnowflake,
  messageId: discordSnowflake,
});

export type BadgeContext = z.output<typeof contextSchema>;

export interface Submission extends BadgeContext {
  readonly username: string;
  readonly attachments: readonly { url: string; filename: string; size: number }[];
}

const accepted = jsonCodec(z.object({ handled: z.literal(true) }));
const review = z.object({
  reviewId: z.uuid(),
  version: z.int().nonnegative(),
  threadId: discordSnowflake,
  sourceMessageId: discordSnowflake,
  userId: discordSnowflake,
});
const statusSchema = z.discriminatedUnion("step", [
  review.extend({
    step: z.enum(["draft", "confirmed", "publishing", "error"]),
    published: z.never().optional(),
  }),
  review.extend({ step: z.literal("done"), published: z.string().max(256) }),
]);
const designerStatus = jsonCodec(statusSchema.and(z.object({ isDesigner: z.literal(true) })));
const accessSchema = review
  .extend({ actorId: discordSnowflake, canPublish: z.boolean() })
  .refine(({ actorId, userId, canPublish }) => canPublish || actorId === userId);
const accessReply = jsonCodec(z.object({ workshopUrl: z.string() }));

export type BadgeStatus = z.output<typeof statusSchema>;

/** Validate the unmodified string. URL parsing can hide credentials, whitespace and dot segments. */
function publicationMatches(url: string, preview: boolean) {
  return preview ? previewArchive(url) : /^https:\/\/phack\.rs\/badge-\d+(?:-\d+)+$/u.test(url);
}

export interface BadgeAccess extends z.output<typeof review> {
  readonly actorId: string;
  readonly canPublish: boolean;
}

export interface BadgeClient {
  submit(input: Submission): Promise<Result<void, KnownError>>;
  status(input: BadgeContext): Promise<Result<BadgeStatus, KnownError>>;
  access(input: BadgeAccess): Promise<Result<string, KnownError>>;
}

type Operation = "submit" | "status" | "access";
type Transport = (url: URL, options: RequestInit) => Promise<Response>;

function invalid(issue: string) {
  return new InvalidInput({ subject: "Badges", issues: [issue] });
}

/** A timeout can follow a committed draft. Recover by looking up its source message. */
function uncertain(operation: Operation) {
  if (operation === "submit") {
    return new RecoveryRequired({
      operation: "submit badge",
      detail: "could not confirm submission",
      remediation: "check workshop status before submitting again",
    });
  }
  return new Transient({
    operation: operation === "status" ? "read badge status" : "request workshop access",
    detail: "service unavailable",
  });
}

/** Keep only the rejection code. Error bodies can contain signed URLs and claim tokens. */
async function readReply(
  reply: Response,
  operation: Operation,
): Promise<Result<string, KnownError>> {
  const { status } = reply;
  if (status >= 400 && status < 500 && status !== 408 && status !== 429)
    return Result.err(new UpstreamError({ service: "Badges", status, detail: "request rejected" }));
  if (!reply.ok || !reply.body) return Result.err(uncertain(operation));
  const buffers: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of reply.body) {
    length += chunk.byteLength;
    if (length > 65_536) return Result.err(uncertain(operation));
    buffers.push(chunk);
  }
  return Result.ok(new TextDecoder().decode(Buffer.concat(buffers)));
}

/** Never forward the workshop bearer through redirects. */
export function createBadgeClient(
  origin: string,
  secret: string,
  channelId: string,
  request: Transport = fetch,
): BadgeClient {
  const endpoint = URL.parse(origin);
  const preview = endpoint?.origin === previewOrigin;
  const post = async (
    operation: Operation,
    payload: z.JSONType,
  ): Promise<Result<string, KnownError>> => {
    if (
      !endpoint ||
      endpoint.protocol !== "https:" ||
      preview !== (channelId === previewChannel) ||
      (origin !== endpoint.origin && origin !== `${endpoint.origin}/`) ||
      secret.trim().length < 32 ||
      !discordSnowflake.safeParse(channelId).success
    )
      return Result.err(invalid("invalid workshop configuration"));

    return Result.flatten(
      await Result.tryPromise({
        try: async (): Promise<Result<string, KnownError>> => {
          const reply = await request(new URL(`/badges/${operation}`, endpoint), {
            method: "POST",
            headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(20_000),
            redirect: "error",
          });
          return readReply(reply, operation);
        },
        catch: () => uncertain(operation),
      }),
    );
  };

  return {
    async submit(input) {
      const context = contextSchema.safeParse(input);
      if (!context.success) return Result.err(invalid("invalid submission context"));
      const response = await post("submit", {
        kind: "workshop",
        messageId: input.messageId,
        principal: { userId: input.userId, username: input.username, canManufacture: false },
        channel: { id: channelId },
        thread: { id: input.threadId, parentId: channelId },
        content: "",
        attachments: input.attachments.map(({ url, filename, size }) => ({ url, filename, size })),
      });
      if (Result.isError(response)) return response;
      if (!accepted.safeParse(response.value).success) return Result.err(uncertain("submit"));
      return Result.ok();
    },
    async status(input) {
      const context = contextSchema.safeParse(input);
      if (!context.success) return Result.err(invalid("invalid status context"));
      const response = await post("status", context.data);
      if (Result.isError(response)) return response;
      const parsed = designerStatus.safeParse(response.value);
      if (!parsed.success) return Result.err(invalid("invalid workshop status"));
      const { isDesigner: _designer, ...status } = parsed.data;
      if (status.threadId !== input.threadId || status.userId !== input.userId)
        return Result.err(invalid("unexpected owner or thread"));
      if (status.step === "done" && !publicationMatches(status.published, preview))
        return Result.err(invalid("invalid publication link"));
      // A newer source message retires the earlier poller without editing its Discord reply.
      return Result.ok(status);
    },
    async access(input) {
      const context = accessSchema.safeParse(input);
      if (!context.success || !endpoint)
        return Result.err(invalid("invalid workshop access request"));
      const response = await post("access", context.data);
      if (Result.isError(response)) return response;
      const link = accessReply.safeParse(response.value).data?.workshopUrl;
      const prefix = `${endpoint.origin}/admin#claim=`;
      if (!link?.startsWith(prefix) || !/^[A-Za-z0-9_-]{43}$/u.test(link.slice(prefix.length)))
        return Result.err(invalid("invalid workshop link"));
      return Result.ok(link);
    },
  };
}
