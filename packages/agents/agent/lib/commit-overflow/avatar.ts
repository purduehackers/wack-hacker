import type { REST } from "@discordjs/rest";
import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { httpStatusOf } from "@repo/shared/errors";
import { discordSnowflake } from "@repo/shared/formats";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { readMediaBody } from "../discord/media.ts";
import { hatEditSchema, moveHat, renderPfp } from "./render.ts";

const username = z.string().regex(/^(?!.*\.\.)[a-z0-9._]{2,32}$/iu);
const mention = /^<@!?(\d{17,20})>$/u;
const offset = z.int().min(-512).max(512).optional();
export const pfpInputSchema = z.strictObject({
  member: z
    .string()
    .trim()
    .refine(
      (s) => mention.test(s) || username.safeParse(s.replace(/^@/u, "")).success,
      "Use a Discord mention, user ID or exact username.",
    )
    .optional()
    .describe("Omit for yourself. Otherwise supply a Discord mention, user ID or exact username."),
  santaHat: z.boolean().default(false).describe("Set true when adding or moving the Santa hat."),
  hatOffsetX: offset.describe(
    "Move the last hat by this many pixels, positive right or negative left.",
  ),
  hatOffsetY: offset.describe(
    "Move the last hat by this many pixels, positive down or negative up.",
  ),
  hatRotationDegrees: z
    .number()
    .min(-360)
    .max(360)
    .optional()
    .describe("Turn by degrees this turn. Positive clockwise, negative counterclockwise."),
  hatSizeChangePercent: z
    .number()
    .min(-99)
    .max(200)
    .optional()
    .describe(
      "Relative size change this turn. Use 20 for 20% bigger, -20 for 20% smaller, 100 for double.",
    ),
  freshHat: z
    .boolean()
    .optional()
    .describe("Set true only to start a NEW hat with custom adjustments on the current avatar."),
  resetHatPosition: z
    .boolean()
    .optional()
    .describe("Reset only the position, preserving rotation and size."),
  resetHat: z.boolean().optional().describe("Restore original position, rotation and size."),
});

const memberSchema = z.object({
  pending: z.boolean().optional(),
  user: z.object({
    id: discordSnowflake,
    username: z.string().min(1),
    avatar: z
      .string()
      .regex(/^(?:a_)?[0-9a-f]{32}$/u)
      .nullable(),
  }),
});

export async function memberById(rest: Pick<REST, "get">, id: string, signal: AbortSignal) {
  try {
    const member = memberSchema.parse(
      await rest.get(Routes.guildMember(DISCORD_GUILD_ID, discordSnowflake.parse(id)), { signal }),
    );
    return !member.pending && member.user.id === id ? member.user : undefined;
  } catch (cause) {
    if (httpStatusOf(cause) === 404) return undefined;
    throw cause;
  }
}

interface PfpContext {
  readonly rest: Pick<REST, "get">;
  readonly requesterId: string;
  readonly signal: AbortSignal;
  readonly optedOut: (id: string) => Promise<boolean>;
  readonly loadEdit: (memberId: string) => Promise<unknown>;
  readonly download: (url: string, init: RequestInit) => Promise<Response>;
}

type LookupContext = Pick<PfpContext, "rest" | "requesterId" | "signal">;

/** The requester when `member` is omitted, else one exact, active guild member. */
export async function findUser(
  member: string | undefined,
  { rest, requesterId, signal }: LookupContext,
) {
  const viewer = await memberById(rest, requesterId, signal);
  if (!viewer || !member) return viewer;
  const id = mention.exec(member)?.[1] ?? discordSnowflake.safeParse(member).data;
  if (id) return id === requesterId ? viewer : memberById(rest, id, signal);

  // Discord searches nickname and username prefixes. Never use the first hit.
  const name = member.replace(/^@/u, "").toLowerCase();
  const query = new URLSearchParams({ query: name, limit: "1000" });
  const results = await rest.get(Routes.guildMembersSearch(DISCORD_GUILD_ID), { query, signal });
  const matches = z
    .array(memberSchema)
    .parse(results)
    .filter((match) => !match.pending && match.user.username.toLowerCase() === name);
  return matches.length === 1 ? matches[0]?.user : undefined;
}

export async function generatePfp(input: z.output<typeof pfpInputSchema>, ctx: PfpContext) {
  const user = await findUser(input.member, ctx);
  if (!user || (await ctx.optedOut(user.id))) {
    return {
      ok: false,
      error:
        "Profile picture unavailable. Use an active Purdue Hackers member's mention or exact username.",
    } as const;
  }

  const editing =
    !input.freshHat &&
    (input.resetHat ||
      input.resetHatPosition ||
      input.hatOffsetX !== undefined ||
      input.hatOffsetY !== undefined ||
      input.hatRotationDegrees !== undefined ||
      input.hatSizeChangePercent !== undefined);
  const saved = editing ? hatEditSchema.safeParse(await ctx.loadEdit(user.id)).data : undefined;
  if (editing && !saved) {
    return {
      ok: false,
      error:
        "No editable hat for this member in this channel. Start a new Santa hat PFP from a hat-free avatar before editing.",
    } as const;
  }
  const picture = saved ? await moveHat(saved, input) : await freshPfp(user, input, ctx);
  const name = username.safeParse(user.username).data?.toLowerCase();
  const editor = "https://commit.purduehackers.com/pfp-generator";
  return {
    ok: true,
    ...picture,
    memberId: user.id,
    filename: `commit-overflow${name ? "-" + name : ""}${picture.edit ? "-santa" : ""}.png`,
    alt: `Discord avatar dithered in Commit Overflow green${picture.edit ? " with a Santa hat" : ""}.`,
    ...(name ? { editorUrl: `${editor}?username=${name}` } : {}),
  } as const;
}

async function freshPfp(
  user: z.output<typeof memberSchema>["user"],
  input: z.output<typeof pfpInputSchema>,
  ctx: PfpContext,
) {
  // The web generator uses the global avatar and a static frame for animated avatars.
  const path = user.avatar
    ? `avatars/${user.id}/${user.avatar}.png?size=512`
    : `embed/avatars/${(BigInt(user.id) >> 22n) % 6n}.png`;
  const response = await ctx.download(`https://cdn.discordapp.com/${path}`, {
    redirect: "error",
    signal: ctx.signal,
  });
  if (!response.ok) throw new Error("Discord avatar unavailable");
  const bytes = await readMediaBody(response, 4_000_000);
  return renderPfp(bytes, { ...input, santaHat: input.santaHat || (input.freshHat ?? false) });
}
