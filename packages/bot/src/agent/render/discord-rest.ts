/** @fileoverview Discord REST port backed by the gateway client's single rate-limit manager. */

import { DISCORD_WRITE_TIMEOUT_MS } from "@repo/shared/conversations";
import { Transient, UpstreamError } from "@repo/shared/errors";
import { wireNull } from "@repo/shared/json";
import type { RenderArtifact, RenderEmbed } from "@repo/shared/wire";
import { Result } from "better-result";
import type {
  APIMessage,
  Client,
  RESTPatchAPIChannelMessageJSONBody,
  RESTPostAPIChannelMessageJSONBody,
} from "discord.js";
import { ComponentType, MessageFlags } from "discord.js";
import { z } from "zod";

import { synchronizeAttachments, type ArtifactLoader } from "./attachments.ts";
import { type DiscordError, toDiscordError } from "./discord-error.ts";

export type { DiscordError } from "./discord-error.ts";
type RestClient = Pick<Client["rest"], "delete" | "patch" | "post" | "get">;

type PostedMessage = Pick<APIMessage, "content" | "id">;

/** The only fields this module reads back from a created message. */
const postedMessageSchema = z.object({ id: z.string().min(1), content: z.string() });

const flaggedMessage = z.object({ id: z.string(), flags: z.int().nonnegative().default(0) });

/**
 * IS_COMPONENTS_V2 cannot be unset. Discord requires content to be null on
 * these messages, so an arbitrarily late legacy preview with text is invalid.
 * https://docs.discord.com/developers/resources/message#edit-message
 */
function sealMessage(rest: RestClient) {
  return async (
    channelId: string,
    messageId: string,
    components: NonNullable<RESTPatchAPIChannelMessageJSONBody["components"]>,
    beforeWrite: () => Promise<boolean>,
  ): Promise<Result<undefined, DiscordError>> => {
    const route = `/channels/${channelId}/messages/${messageId}` as const;
    const response = await Result.tryPromise({
      try: () => rest.get(route, { signal: AbortSignal.timeout(20_000) }),
      catch: toDiscordError("read Discord message flags"),
    });
    if (Result.isError(response)) return response;
    const previous = flaggedMessage.safeParse(response.value);
    if (!previous.success || previous.data.id !== messageId) return invalidSeal();
    const flags = previous.data.flags | MessageFlags.IsComponentsV2;
    if (!(await beforeWrite())) return invalidSeal();
    const body: RESTPatchAPIChannelMessageJSONBody = {
      flags,
      content: wireNull,
      embeds: [],
      components,
      allowed_mentions: { parse: [] },
    };
    const edited = await Result.tryPromise({
      try: () => rest.patch(route, { body, signal: AbortSignal.timeout(DISCORD_WRITE_TIMEOUT_MS) }),
      catch: toDiscordError("finalize Discord reply"),
    });
    if (Result.isError(edited)) return edited;
    const saved = flaggedMessage.safeParse(edited.value);
    if (
      !saved.success ||
      saved.data.id !== messageId ||
      !(saved.data.flags & MessageFlags.IsComponentsV2)
    )
      return invalidSeal();
    return Result.ok(undefined);
  };
}

function invalidSeal() {
  return Result.err(
    new Transient({
      operation: "finalize Discord reply",
      detail: "Unconfirmed Components V2 edit",
    }),
  );
}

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
          signal: AbortSignal.timeout(DISCORD_WRITE_TIMEOUT_MS),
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
          signal: AbortSignal.timeout(DISCORD_WRITE_TIMEOUT_MS),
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
    sealMessage: sealMessage(rest),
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
            signal: AbortSignal.timeout(DISCORD_WRITE_TIMEOUT_MS),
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
            signal: AbortSignal.timeout(DISCORD_WRITE_TIMEOUT_MS),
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
            signal: AbortSignal.timeout(DISCORD_WRITE_TIMEOUT_MS),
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
            signal: AbortSignal.timeout(DISCORD_WRITE_TIMEOUT_MS),
          }),
        catch: toDiscordError("reply to discord message"),
      });
      return created.andThen((raw) => readPostedMessage(raw));
    },
  };
}

export type DiscordRest = ReturnType<typeof createDiscordRest>;
