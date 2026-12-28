/**
 * @fileoverview Members can view their project card and manage reminders.
 * Only admins can look up another member's card.
 */
import { remindersEnabled, setReminders } from "@repo/shared/commit-overflow";
import { profileSchema, projectEmbed } from "@repo/shared/commit-overflow/card";
import type { Profile } from "@repo/shared/commit-overflow/card";
import { DISCORD_IDS, UserRole, roleAtLeast } from "@repo/shared/discord";
import { messageOf, Transient } from "@repo/shared/errors";
import { isOptedOut } from "@repo/shared/privacy";
import type { RedisClient } from "@repo/shared/redis";
import { Result } from "better-result";
import { MessageFlags, SlashCommandBuilder } from "discord.js";
import type { User } from "discord.js";
import { z } from "zod";

import type { SlashCommand } from "../framework/commands.ts";
import { signedRequest, SITE } from "../integrations/commit-overflow.ts";
import { roleOf } from "../utils/roles.ts";

export const builder = new SlashCommandBuilder();
builder
  .setName("commit-overflow")
  .setDescription("Winter project activity")
  .addSubcommand((sub) =>
    sub
      .setName("view")
      .setDescription("See your project card and progress toward the badge")
      .addUserOption((opt) =>
        opt.setName("user").setDescription("Admins only: look up another builder’s card"),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("notifications")
      .setDescription("Turn daily Commit Overflow commit reminders on or off")
      .addBooleanOption((opt) =>
        opt.setName("enable").setDescription("Receive a ping 12 hours before the day ends"),
      ),
  );

const stats = z
  .object({
    handle: z.string().regex(/^[a-z0-9_.-]+$/u),
    updates: z.int(),
    days: z.int(),
    goal: z.int(),
  })
  .nullable();

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** What a lookup needs. Tests pass their own `fetch` and Redis. */
export interface ViewDeps {
  readonly redis: Pick<RedisClient, "sismember">;
  readonly secret: string | undefined;
  readonly fetch?: typeof fetch;
}

/** Discord identity and avatar URL for the project owner. */
export interface CardOwner {
  readonly id: string;
  readonly username: string;
  readonly avatar: string;
}

type Found =
  | { readonly kind: "card"; readonly profile: Profile }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "none" };

async function read(payload: unknown, secret: string, request: typeof fetch) {
  return await request(SITE + "/api/discord", {
    ...signedRequest(JSON.stringify(payload), secret),
    redirect: "error",
    signal: AbortSignal.timeout(7000),
  });
}

/** Older deployments only support text summaries. */
function summary(data: z.output<typeof stats>): Found {
  if (!data) return { kind: "none" };
  const left = data.goal - data.days;
  const badge = left <= 0 ? "Badge earned!" : `${plural(left, "more day")} to earn the badge.`;
  return {
    kind: "text",
    text: `${SITE}/@${data.handle}\n${plural(data.updates, "update")} across ${plural(data.days, "day")}. ${badge}`,
  };
}

const readError = (cause: unknown) =>
  new Transient({ operation: "read Commit Overflow progress", detail: messageOf(cause) });

async function lookup(
  owner: string,
  secret: string,
  request: typeof fetch,
): Promise<Result<Found, Transient>> {
  const result = await Result.tryPromise({
    try: async (): Promise<Result<Found, Transient>> => {
      const profile = await read({ action: "profile", owner }, secret, request);
      // Older deployments reject the profile action as a malformed snapshot.
      const legacy = profile.status === 400;
      const response = legacy ? await read({ action: "view", owner }, secret, request) : profile;
      if (!response.ok) return Result.err(readError(`Commit Overflow returned ${response.status}`));
      const body: unknown = await response.json();
      if (legacy) {
        const parsed = stats.safeParse(body);
        return parsed.success
          ? Result.ok(summary(parsed.data))
          : Result.err(readError(parsed.error));
      }
      const parsed = profileSchema.nullable().safeParse(body);
      if (!parsed.success) return Result.err(readError(parsed.error));
      return Result.ok(parsed.data ? { kind: "card", profile: parsed.data } : { kind: "none" });
    },
    catch: readError,
  });
  return Result.flatten(result);
}

/** Check access and publication preferences before requesting a project card. */
export async function viewReply(
  viewer: { readonly id: string; readonly role: UserRole },
  target: CardOwner,
  deps: ViewDeps,
) {
  const self = target.id === viewer.id;
  if (!self && !roleAtLeast(viewer.role, UserRole.Admin)) {
    return Result.ok({
      content:
        "Only admins can look up another builder’s card. Run `/commit-overflow view` without a user to see yours.",
    });
  }
  if (!deps.secret) return Result.ok({ content: "Commit Overflow sync is currently off." });
  const optedOut = await Result.tryPromise({
    try: () => isOptedOut(deps.redis, target.id),
    catch: readError,
  });
  if (Result.isError(optedOut)) return Result.err(optedOut.error);
  if (optedOut.value) {
    return Result.ok({
      content: self
        ? "Wack Hacker publishing is off. Check /privacy view."
        : "No public project available.",
    });
  }
  const result = await lookup(target.id, deps.secret, deps.fetch ?? fetch);
  if (Result.isError(result)) return Result.err(result.error);
  const found = result.value;
  if (found.kind === "text") return Result.ok({ content: found.text });
  if (found.kind === "card") {
    return Result.ok({
      embeds: [projectEmbed(found.profile, { name: target.username, iconUrl: target.avatar })],
    });
  }
  return Result.ok({
    content: self
      ? `No public project yet. Start a thread in <#${DISCORD_IDS.channels.COMMIT_OVERFLOW}>.`
      : `${target.username} has no public project this season.`,
  });
}

const owner = (user: User): CardOwner => ({
  id: user.id,
  username: user.username,
  avatar: user.displayAvatarURL({ extension: "png", size: 256 }),
});

const ON =
  "Commit Overflow reminders are **on**. Wack Hacker will ping you in your project thread 12 hours before the day ends if you have not committed yet.";
const OFF =
  "Commit Overflow reminders are **off**. Turn them back on with `/commit-overflow notifications enable:true`.";

/** Report the reminder preference after any requested change. */
export async function notificationsReply(
  userId: string,
  enable: boolean | undefined,
  redis: Pick<RedisClient, "sismember" | "sadd" | "srem">,
) {
  if (enable !== undefined) await setReminders(redis, userId, enable);
  return (await remindersEnabled(redis, userId)) ? ON : OFF;
}

/** Build the Commit Overflow slash command for this Discord client. */
export function commitCommand(
  redis: Pick<RedisClient, "sismember" | "sadd" | "srem">,
  secret: string | undefined,
): SlashCommand {
  return {
    builder,
    execute: async (interaction) => {
      const notifications = interaction.options.getSubcommand() === "notifications";
      const result = await Result.tryPromise({
        try: async (): Promise<Result<void, Transient>> => {
          await interaction.deferReply(notifications ? { flags: MessageFlags.Ephemeral } : {});
          if (notifications) {
            const enable = interaction.options.getBoolean("enable") ?? undefined;
            await interaction.editReply({
              content: await notificationsReply(interaction.user.id, enable, redis),
              allowedMentions: { parse: [] },
            });
            return Result.ok();
          }
          const viewer = { id: interaction.user.id, role: roleOf(interaction) };
          const target = owner(interaction.options.getUser("user") ?? interaction.user);
          const reply = await viewReply(viewer, target, { redis, secret });
          if (reply.status === "error") return Result.err(reply.error);
          await interaction.editReply({ ...reply.value, allowedMentions: { parse: [] } });
          return Result.ok();
        },
        catch: (cause) =>
          new Transient({
            operation: notifications
              ? "update Commit Overflow reminders"
              : "read Commit Overflow progress",
            detail: messageOf(cause),
          }),
      });
      return Result.flatten(result);
    },
  };
}
