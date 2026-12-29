/** @fileoverview Build a download for the member who invoked the Discord avatar command. */

import { Result } from "better-result";
import {
  AttachmentBuilder,
  type ChatInputCommandInteraction,
  type InteractionEditReplyOptions,
  type SlashCommandSubcommandBuilder,
} from "discord.js";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { NotFound, UpstreamError } from "../../shared/core/errors.ts";
import { discordSnowflake } from "../../shared/core/formats.ts";
import { isOptedOut } from "../../shared/core/privacy.ts";
import type { RedisClient } from "../../shared/core/redis/client.ts";
import {
  hatEditSchema,
  moveHat,
  renderPfp,
  type RenderedPfp,
} from "./commit-overflow-avatar-render.ts";

/** The first render uses your current avatar. Subsequent nudges reuse the original layers. */
export function avatarCommand(sub: SlashCommandSubcommandBuilder): SlashCommandSubcommandBuilder {
  return sub
    .setName("avatar")
    .setDescription("Download your Discord avatar in Commit Overflow colors")
    .addBooleanOption((opt) =>
      opt.setName("hat").setDescription("Start a new Santa hat edit on your current avatar"),
    )
    .addIntegerOption((opt) =>
      opt
        .setName("x")
        .setDescription("Shift the hat right in pixels (negative moves left)")
        .setMinValue(-512)
        .setMaxValue(512),
    )
    .addIntegerOption((opt) =>
      opt
        .setName("y")
        .setDescription("Shift the hat down in pixels (negative moves up)")
        .setMinValue(-512)
        .setMaxValue(512),
    )
    .addIntegerOption((opt) =>
      opt
        .setName("rotation")
        .setDescription("Turn the hat clockwise in degrees")
        .setMinValue(-360)
        .setMaxValue(360),
    )
    .addIntegerOption((opt) =>
      opt
        .setName("scale")
        .setDescription("Grow the hat by this percent (negative shrinks)")
        .setMinValue(-99)
        .setMaxValue(200),
    )
    .addBooleanOption((opt) =>
      opt.setName("reset").setDescription("Restore the original hat placement, size and rotation"),
    )
    .addBooleanOption((opt) =>
      opt
        .setName("reset-position")
        .setDescription("Recenter the hat and keep your size and rotation"),
    );
}

type Invocation = Pick<ChatInputCommandInteraction, "guildId" | "channelId"> & {
  user: Pick<ChatInputCommandInteraction["user"], "avatar" | "bot" | "id">;
  options: {
    getInteger(name: string): number | null;
    getBoolean(name: string): boolean | null;
  };
};
type Storage = Pick<RedisClient, "get" | "set" | "sismember">;
type Download = (url: string, options: RequestInit) => Promise<Response>;

const offset = z.int().min(-512).max(512).optional();
const request = z.object({
  guild: z.literal(DISCORD_GUILD_ID),
  channel: discordSnowflake,
  id: discordSnowflake,
  bot: z.literal(false),
  hash: z
    .string()
    .regex(/^(?:a_)?[0-9a-f]{32}$/u)
    .nullable(),
  santaHat: z.boolean(),
  hatOffsetX: offset,
  hatOffsetY: offset,
  hatRotationDegrees: z.int().min(-360).max(360).optional(),
  hatSizeChangePercent: z.int().min(-99).max(200).optional(),
  resetHat: z.boolean(),
  resetHatPosition: z.boolean(),
});
type RequestData = z.output<typeof request>;

const maxBytes = 4 * 1024 * 1024;
const pngMagic = Buffer.from("89504e470d0a1a0a", "hex");

function invalidPhoto() {
  return new UpstreamError({
    service: "Discord CDN",
    status: 502,
    detail: "Invalid avatar response",
  });
}

async function picture(input: RequestData, download: Download) {
  const { id, hash } = input;
  const index = Result.try({ try: () => (BigInt(id) >> 22n) % 6n, catch: invalidPhoto });
  if (Result.isError(index)) return Result.err(index.error);
  const path = hash ? `avatars/${id}/${hash}.png?size=512` : `embed/avatars/${index.value}.png`;
  const response = await download("https://cdn.discordapp.com/" + path, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(6000),
  });
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    response.headers.get("content-type")?.split(";")[0] !== "image/png" ||
    Number(response.headers.get("content-length")) > maxBytes
  ) {
    await response.body?.cancel();
    return Result.err(invalidPhoto());
  }
  const parts: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > maxBytes) return Result.err(invalidPhoto());
    parts.push(chunk);
  }
  const bytes = Buffer.concat(parts);
  if (!bytes.subarray(0, 8).equals(pngMagic)) return Result.err(invalidPhoto());
  return renderPfp(bytes, input);
}

async function adjustHat(input: RequestData, redis: Storage, key: string) {
  const saved = hatEditSchema.safeParse(await redis.get(key));
  if (!saved.success) return Result.err(new NotFound({ kind: "Hat layers", id: key }));
  return moveHat(saved.data, input);
}

const missing = {
  content: "Use `/commit-overflow avatar hat:True` here first. Hat edits last 24 hours.",
};
const blocked = {
  content: "Avatar downloads require permission to use your photo. Check `/privacy view`.",
};
const unavailable = { content: "I couldn't make that avatar. Try again in a bit." };

async function render(input: RequestData, redis: Storage, download: Download) {
  if (await isOptedOut(redis, input.id)) return blocked;
  const key = `wack:commit-overflow:avatar:v1:${input.channel}:${input.id}`;
  const adjust =
    input.resetHat ||
    input.resetHatPosition ||
    [input.hatOffsetX, input.hatOffsetY, input.hatRotationDegrees, input.hatSizeChangePercent].some(
      (v) => v !== undefined,
    );
  const rendered: Result<RenderedPfp, NotFound | UpstreamError> =
    adjust && !input.santaHat ? await adjustHat(input, redis, key) : await picture(input, download);
  if (Result.isError(rendered)) return rendered.error instanceof NotFound ? missing : unavailable;
  if (rendered.value.edit) {
    if (await isOptedOut(redis, input.id)) return blocked;
    if ((await redis.set(key, rendered.value.edit, { ex: 86_400 })) !== "OK") return unavailable;
  }
  if (await isOptedOut(redis, input.id)) return blocked;
  return {
    files: [
      new AttachmentBuilder(rendered.value.body, {
        name: "commit-overflow.png",
        description: rendered.value.edit
          ? "Your Discord avatar in black and green with a red Santa hat."
          : "Your Discord avatar in black and green.",
      }),
    ],
  };
}

/** Return a private attachment for the dispatcher. No user option or supplied URL selects its source. */
export async function avatar(
  interaction: Invocation,
  redis: Storage,
  download: Download = fetch,
): Promise<InteractionEditReplyOptions> {
  const { user, options } = interaction;
  const parsed = request.safeParse({
    guild: interaction.guildId,
    channel: interaction.channelId,
    id: user.id,
    bot: user.bot,
    hash: user.avatar,
    santaHat: options.getBoolean("hat") ?? false,
    resetHat: options.getBoolean("reset") ?? false,
    resetHatPosition: options.getBoolean("reset-position") ?? false,
    hatOffsetX: options.getInteger("x") ?? undefined,
    hatOffsetY: options.getInteger("y") ?? undefined,
    hatRotationDegrees: options.getInteger("rotation") ?? undefined,
    hatSizeChangePercent: options.getInteger("scale") ?? undefined,
  });
  if (!parsed.success) return { content: "I couldn't verify this avatar request." };
  const reply = await Result.tryPromise(() => render(parsed.data, redis, download));
  return Result.isOk(reply) ? reply.value : unavailable;
}
