/** @fileoverview Resolve active Discord members and generate Commit Overflow profile pictures. */

import type { REST } from "@discordjs/rest";
import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../shared/core/discord/index.ts";
import {
  httpStatusOf,
  InvalidInput,
  Transient,
  UpstreamError,
} from "../../../../../shared/core/errors.ts";
import { discordSnowflake } from "../../../../../shared/core/formats.ts";
import { readMediaBody } from "../discord/media.ts";
import { hatEditSchema, moveHat, type RenderedPfp, renderPfp } from "./render.ts";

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

type User = z.output<typeof memberSchema>["user"];
type MemberResult = Result<User, InvalidInput | UpstreamError | Transient>;

function unavailable() {
  return new InvalidInput({
    subject: "Discord member",
    issues: [
      "Profile picture unavailable. Use an active Purdue Hackers member's mention or exact username.",
    ],
  });
}

/** Keep Discord's HTTP status when the SDK received a response. */
export function discordFailure(cause: unknown) {
  const status = httpStatusOf(cause);
  return status === undefined
    ? new Transient({ operation: "Discord request", detail: "No response" })
    : new UpstreamError({ service: "Discord", status, detail: "Request failed" });
}

function invalidResponse() {
  return new UpstreamError({ service: "Discord", status: 502, detail: "Invalid member response" });
}

async function memberById(
  rest: Pick<REST, "get">,
  id: string,
  signal: AbortSignal,
): Promise<MemberResult> {
  if (!discordSnowflake.safeParse(id).success) return Result.err(unavailable());
  const response = await Result.tryPromise({
    try: () => rest.get(Routes.guildMember(DISCORD_GUILD_ID, id), { signal }),
    catch: discordFailure,
  });
  if (Result.isError(response)) {
    const { error } = response;
    return UpstreamError.is(error) && error.status === 404 ? Result.err(unavailable()) : response;
  }
  const member = memberSchema.safeParse(response.value);
  if (!member.success) return Result.err(invalidResponse());
  if (member.data.pending || member.data.user.id !== id) return Result.err(unavailable());
  return Result.ok(member.data.user);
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

/** Verify the requester is active before resolving a target by ID or exact username. */
export async function findUser(
  member: string | undefined,
  { rest, requesterId, signal }: LookupContext,
): Promise<MemberResult> {
  const viewer = await memberById(rest, requesterId, signal);
  if (Result.isError(viewer) || !member) return viewer;
  const id = mention.exec(member)?.[1] ?? discordSnowflake.safeParse(member).data;
  if (id) return id === requesterId ? viewer : memberById(rest, id, signal);

  // Discord searches nickname and username prefixes. Never use the first hit.
  const name = member.replace(/^@/u, "").toLowerCase();
  const query = new URLSearchParams({ query: name, limit: "1000" });
  const response = await Result.tryPromise({
    try: () => rest.get(Routes.guildMembersSearch(DISCORD_GUILD_ID), { query, signal }),
    catch: discordFailure,
  });
  if (Result.isError(response)) return response;
  const results = z.array(memberSchema).safeParse(response.value);
  if (!results.success) return Result.err(invalidResponse());
  const matches = results.data.filter(
    (match) => !match.pending && match.user.username.toLowerCase() === name,
  );
  const [match] = matches;
  if (!match || matches.length !== 1) return Result.err(unavailable());
  return Result.ok(match.user);
}

type PfpInput = z.output<typeof pfpInputSchema>;

async function pictureFor(
  user: User,
  input: PfpInput,
  ctx: PfpContext,
): Promise<Result<RenderedPfp, InvalidInput | UpstreamError | Transient>> {
  const editing =
    !input.freshHat &&
    (input.resetHat ||
      input.resetHatPosition ||
      input.hatOffsetX !== undefined ||
      input.hatOffsetY !== undefined ||
      input.hatRotationDegrees !== undefined ||
      input.hatSizeChangePercent !== undefined);
  if (!editing) return freshPfp(user, input, ctx);
  const saved = await Result.tryPromise({
    try: () => ctx.loadEdit(user.id),
    catch: () => new Transient({ operation: "Load hat edit", detail: "Storage unavailable" }),
  });
  if (Result.isError(saved)) return saved;
  const edit = hatEditSchema.safeParse(saved.value);
  if (!edit.success) {
    return Result.err(
      new InvalidInput({
        subject: "hat edit",
        issues: [
          "No editable hat for this member in this channel. Start a new Santa hat PFP from a hat-free avatar before editing.",
        ],
      }),
    );
  }
  return moveHat(edit.data, input);
}

/** Check publication consent before accessing either the saved layers or the Discord avatar. */
export function generatePfp(input: PfpInput, ctx: PfpContext) {
  return Result.gen(async function* () {
    const user = yield* Result.await(findUser(input.member, ctx));
    const blocked = yield* Result.await(
      Result.tryPromise({
        try: () => ctx.optedOut(user.id),
        catch: () =>
          new Transient({ operation: "Check publication consent", detail: "Storage unavailable" }),
      }),
    );
    if (blocked) return Result.err(unavailable());
    const picture = yield* Result.await(pictureFor(user, input, ctx));
    const name = username.safeParse(user.username).data?.toLowerCase();
    const editor = "https://commit.purduehackers.com/pfp-generator";
    const result = {
      ...picture,
      memberId: user.id,
      filename: `commit-overflow${name ? "-" + name : ""}${picture.edit ? "-santa" : ""}.png`,
      alt: `Discord avatar dithered in Commit Overflow green${picture.edit ? " with a Santa hat" : ""}.`,
    };
    return Result.ok(name ? { ...result, editorUrl: `${editor}?username=${name}` } : result);
  });
}

async function freshPfp(user: User, input: PfpInput, ctx: PfpContext) {
  const download = await Result.tryPromise({
    try: () => {
      // The web generator uses the global avatar and a static frame for animated avatars.
      const path = user.avatar
        ? `avatars/${user.id}/${user.avatar}.png?size=512`
        : `embed/avatars/${(BigInt(user.id) >> 22n) % 6n}.png`;
      return ctx.download(`https://cdn.discordapp.com/${path}`, {
        redirect: "error",
        signal: ctx.signal,
      });
    },
    catch: () => new Transient({ operation: "Download Discord avatar", detail: "No response" }),
  });
  if (Result.isError(download)) return download;
  const response = download.value;
  if (!response.ok) {
    return Result.err(
      new UpstreamError({
        service: "Discord CDN",
        status: response.status,
        detail: "Avatar unavailable",
      }),
    );
  }
  const bytes = await readMediaBody(response, 4_000_000);
  if (Result.isError(bytes)) return bytes;
  return renderPfp(bytes.value, {
    ...input,
    santaHat: input.santaHat || (input.freshHat ?? false),
  });
}
