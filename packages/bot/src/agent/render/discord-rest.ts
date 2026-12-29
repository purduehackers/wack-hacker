/** Discord REST port backed by the gateway client's single rate-limit manager. */

import { UpstreamError } from "@repo/shared/errors";
import type { RenderArtifact, RenderEmbed } from "@repo/shared/wire";
import { Result } from "better-result";
import type {
  APIMessage,
  Client,
  RESTPatchAPIChannelMessageJSONBody,
  RESTPostAPIChannelMessageJSONBody,
} from "discord.js";
import { ComponentType } from "discord.js";
import { z } from "zod";

import { synchronizeAttachments, type ArtifactLoader } from "./attachments.ts";
import { type DiscordError, toDiscordError } from "./discord-error.ts";

export type { DiscordError } from "./discord-error.ts";
type RestClient = Pick<Client["rest"], "delete" | "patch" | "post" | "get">;

type PostedMessage = Pick<APIMessage, "content" | "id">;

/** The only fields this module reads back from a created message. */
const postedMessageSchema = z.object({ id: z.string().min(1), content: z.string() });

/** Validate the unknown response before checkpointing a new message ID. */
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
  ) => synchronizeAttachments({ rest, channelId, messageId, artifacts, load, beforeWrite });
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

/** A missing message already satisfies the delete request. */
function messageDelete(rest: RestClient) {
  return async (channelId: string, messageId: string): Promise<Result<undefined, DiscordError>> => {
    const result = await Result.tryPromise({
      try: () =>
        rest.delete(`/channels/${channelId}/messages/${messageId}`, {
          signal: AbortSignal.timeout(30_000),
        }),
      catch: toDiscordError("delete discord message"),
    });
    if (
      Result.isOk(result) ||
      (result.error instanceof UpstreamError && result.error.status === 404)
    )
      return Result.ok(undefined);
    return result;
  };
}

/** Use the gateway client's rate limit manager for every render request. */
export function createDiscordRest(rest: RestClient) {
  return {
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
              content: components[0]?.type === ComponentType.Container ? undefined : content,
              components,
              allowed_mentions: { parse: [] },
            },
            signal: AbortSignal.timeout(30_000),
          });
          return undefined;
        },
        catch: toDiscordError("edit discord message"),
      }),

    /** Omit content so Discord preserves the decision text when removing controls. */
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
      nonce: string,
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
              nonce,
              enforce_nonce: true,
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
