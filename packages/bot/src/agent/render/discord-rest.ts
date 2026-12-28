/** Discord REST port backed by the gateway client's single rate-limit manager. */

import {
  httpStatusOf,
  messageOf,
  RateLimited,
  Transient,
  UpstreamError,
} from "@repo/shared/errors";
import { Result } from "@repo/shared/result";
import type { RenderArtifact, RenderEmbed } from "@repo/shared/wire";
import type {
  APIMessage,
  Client,
  RESTPatchAPIChannelMessageJSONBody,
  RESTPostAPIChannelMessageJSONBody,
} from "discord.js";
import { ComponentType } from "discord.js";
import { z } from "zod";

import { synchronizeAttachments, type ArtifactLoader } from "./attachments.ts";

export type DiscordError = RateLimited | Transient | UpstreamError;
type RestClient = Pick<Client["rest"], "delete" | "patch" | "post" | "get">;

function toDiscordError(operation: string) {
  return (cause: unknown): DiscordError => {
    const status = httpStatusOf(cause);
    const detail = messageOf(cause);
    if (status === 429) return new RateLimited({ service: "discord", retryAfterMs: 1_000 });
    if (status !== undefined && status < 500) {
      return new UpstreamError({ service: "discord", status, detail });
    }
    return new Transient({ operation, detail });
  };
}

type PostedMessage = Pick<APIMessage, "content" | "id">;

/** The only fields this module reads back from a created message. */
const postedMessageSchema = z.object({ id: z.string().min(1), content: z.string() });

/** `REST#post` is declared as `Promise<unknown>`, so this is the parse boundary. */
function readPostedMessage(created: unknown): Result<PostedMessage, DiscordError> {
  const parsed = postedMessageSchema.safeParse(created);
  if (parsed.success) return Result.ok(parsed.data);
  return Result.err(
    new UpstreamError({
      service: "discord",
      status: 200,
      detail: `invalid message response: ${z.prettifyError(parsed.error)}`,
    }),
  );
}

function attachmentSync(rest: RestClient) {
  return (
    channelId: string,
    messageId: string,
    artifacts: readonly RenderArtifact[],
    load: ArtifactLoader,
    beforeWrite: () => Promise<boolean>,
  ) =>
    Result.tryPromise({
      try: () =>
        synchronizeAttachments({ rest, channelId, messageId, artifacts, load, beforeWrite }),
      catch: toDiscordError("synchronize reply attachments"),
    });
}

/** Replace a message's embeds and leave its text and controls as they are. */
function embedSync(rest: RestClient) {
  return async (
    channelId: string,
    messageId: string,
    embeds: readonly RenderEmbed[],
  ): Promise<Result<undefined, DiscordError>> =>
    Result.tryPromise({
      try: async () => {
        await rest.patch(`/channels/${channelId}/messages/${messageId}`, {
          body: { embeds },
          signal: AbortSignal.timeout(30_000),
        });
        return undefined;
      },
      catch: toDiscordError("set discord message embeds"),
    });
}

/** Delete a message, treating one that is already gone as deleted. */
function messageDelete(rest: RestClient) {
  return async (channelId: string, messageId: string): Promise<Result<undefined, DiscordError>> =>
    Result.tryPromise({
      try: async () => {
        try {
          await rest.delete(`/channels/${channelId}/messages/${messageId}`, {
            signal: AbortSignal.timeout(30_000),
          });
        } catch (cause) {
          if (httpStatusOf(cause) !== 404) throw cause;
        }
        return undefined;
      },
      catch: toDiscordError("delete discord message"),
    });
}

export function createDiscordRest(rest: RestClient) {
  const typing = new Set<string>();
  return {
    // Refresh Discord's ten-second typing indicator only while a turn is
    // making progress. A failed indicator should never delay a real reply.
    indicateTyping(channelId: string) {
      if (typing.has(channelId)) return;
      typing.add(channelId);
      setTimeout(() => typing.delete(channelId), 8000).unref();
      void rest
        .post(`/channels/${channelId}/typing`, { signal: AbortSignal.timeout(2500) })
        .catch(() => undefined);
    },
    syncAttachments: attachmentSync(rest),
    setEmbeds: embedSync(rest),
    postMessage: async (
      channelId: string,
      body: RESTPostAPIChannelMessageJSONBody,
    ): Promise<Result<PostedMessage, DiscordError>> => {
      const created = await Result.tryPromise({
        try: () =>
          rest.post(`/channels/${channelId}/messages`, {
            body,
            signal: AbortSignal.timeout(30_000),
          }),
        catch: toDiscordError("post discord message"),
      });
      return created.andThen((raw) => readPostedMessage(raw));
    },

    editMessage: async (
      channelId: string,
      messageId: string,
      content: string,
      components: NonNullable<RESTPatchAPIChannelMessageJSONBody["components"]> = [],
    ): Promise<Result<undefined, DiscordError>> =>
      Result.tryPromise({
        try: async () => {
          await rest.patch(`/channels/${channelId}/messages/${messageId}`, {
            body: {
              ...(components[0]?.type === ComponentType.Container ? {} : { content }),
              components,
              allowed_mentions: { parse: [] },
            },
            signal: AbortSignal.timeout(30_000),
          });
          return undefined;
        },
        catch: toDiscordError("edit discord message"),
      }),

    /**
     * Take the controls off a message without touching what it says.
     *
     * `content` is omitted from the body rather than sent as `""` — Discord
     * leaves an absent field alone, and the text here is a record of a decision
     * that something else already wrote.
     */
    clearComponents: async (
      channelId: string,
      messageId: string,
    ): Promise<Result<undefined, DiscordError>> =>
      Result.tryPromise({
        try: async () => {
          await rest.patch(`/channels/${channelId}/messages/${messageId}`, {
            body: { components: [] },
            signal: AbortSignal.timeout(30_000),
          });
          return undefined;
        },
        catch: toDiscordError("clear discord message components"),
      }),

    deleteMessage: messageDelete(rest),

    reply: async (
      channelId: string,
      messageId: string,
      content: string,
      nonce?: string,
      components: NonNullable<RESTPostAPIChannelMessageJSONBody["components"]> = [],
    ): Promise<Result<PostedMessage, DiscordError>> => {
      const created = await Result.tryPromise({
        try: () =>
          rest.post(`/channels/${channelId}/messages`, {
            body: {
              content,
              components,
              message_reference: { message_id: messageId, fail_if_not_exists: false },
              allowed_mentions: { parse: [] },
              ...(nonce === undefined ? {} : { nonce, enforce_nonce: true as const }),
            },
            signal: AbortSignal.timeout(30_000),
          }),
        catch: toDiscordError("reply to discord message"),
      });
      return created.andThen((raw) => readPostedMessage(raw));
    },
  };
}

export type DiscordRest = ReturnType<typeof createDiscordRest>;
