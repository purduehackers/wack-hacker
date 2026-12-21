import { remindersEnabled, setReminders } from "@repo/shared/commit-overflow";
import { profileSchema, projectEmbed } from "@repo/shared/commit-overflow/card";
import type { Profile } from "@repo/shared/commit-overflow/card";
import { DISCORD_IDS, UserRole, roleAtLeast } from "@repo/shared/discord";
import { messageOf, Transient } from "@repo/shared/errors";
import { isOptedOut } from "@repo/shared/privacy";
import type { RedisClient } from "@repo/shared/redis";
import { Result } from "@repo/shared/result";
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

/** The person whose card is shown. `avatar` is their Discord avatar URL. */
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

/** The text summary, for a site deploy that can't answer `profile` yet. */
async function summary(owner: string, secret: string, request: typeof fetch): Promise<Found> {
  const response = await read({ action: "view", owner }, secret, request);
  if (!response.ok) throw new Error(`Commit Overflow returned ${response.status}`);
  const data = stats.parse(await response.json());
  if (!data) return { kind: "none" };
  const left = data.goal - data.days;
  const badge = left <= 0 ? "Badge earned!" : `${plural(left, "more day")} to earn the badge.`;
  return {
    kind: "text",
    text: `${SITE}/@${data.handle}\n${plural(data.updates, "update")} across ${plural(data.days, "day")}. ${badge}`,
  };
}

async function lookup(owner: string, secret: string, request: typeof fetch): Promise<Found> {
  const response = await read({ action: "profile", owner }, secret, request);
  // A site without the profile action rejects it as a malformed snapshot.
  if (response.status === 400) return await summary(owner, secret, request);
  if (!response.ok) throw new Error(`Commit Overflow returned ${response.status}`);
  const profile = profileSchema.nullable().parse(await response.json());
  return profile ? { kind: "card", profile } : { kind: "none" };
}

async function card(target: CardOwner, self: boolean, deps: ViewDeps) {
  if (!deps.secret) return { content: "Commit Overflow sync is currently off." };
  if (await isOptedOut(deps.redis, target.id)) {
    return {
      content: self
        ? "Wack Hacker publishing is off. Check /privacy view."
        : "No public project available.",
    };
  }
  const found = await lookup(target.id, deps.secret, deps.fetch ?? fetch);
  if (found.kind === "text") return { content: found.text };
  if (found.kind === "card") {
    return {
      embeds: [projectEmbed(found.profile, { name: target.username, iconUrl: target.avatar })],
    };
  }
  return {
    content: self
      ? `No public project yet. Start a thread in <#${DISCORD_IDS.channels.COMMIT_OVERFLOW}>.`
      : `${target.username} has no public project this season.`,
  };
}

/**
 * The reply to `/commit-overflow view`. Anyone can see their own card. Looking
 * up someone else's is for admins.
 */
export async function viewReply(
  viewer: { readonly id: string; readonly role: UserRole },
  target: CardOwner,
  deps: ViewDeps,
) {
  const self = target.id === viewer.id;
  if (!self && !roleAtLeast(viewer.role, UserRole.Admin)) {
    return {
      content:
        "Only admins can look up another builder’s card. Run `/commit-overflow view` without a user to see yours.",
    };
  }
  return await card(target, self, deps);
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

export async function notificationsReply(
  userId: string,
  enable: boolean | undefined,
  redis: Pick<RedisClient, "sismember" | "sadd" | "srem">,
) {
  if (enable !== undefined) await setReminders(redis, userId, enable);
  return (await remindersEnabled(redis, userId)) ? ON : OFF;
}

export function commitCommand(
  redis: Pick<RedisClient, "sismember" | "sadd" | "srem">,
  secret: string | undefined,
): SlashCommand {
  return {
    builder,
    execute: async (interaction) => {
      const notifications = interaction.options.getSubcommand() === "notifications";
      await interaction.deferReply(notifications ? { flags: MessageFlags.Ephemeral } : {});
      return Result.tryPromise({
        try: async () => {
          if (notifications) {
            const enable = interaction.options.getBoolean("enable") ?? undefined;
            await interaction.editReply({
              content: await notificationsReply(interaction.user.id, enable, redis),
              allowedMentions: { parse: [] },
            });
            return;
          }
          const viewer = { id: interaction.user.id, role: roleOf(interaction) };
          const target = owner(interaction.options.getUser("user") ?? interaction.user);
          const reply = await viewReply(viewer, target, { redis, secret });
          await interaction.editReply({ ...reply, allowedMentions: { parse: [] } });
        },
        catch: (cause) =>
          new Transient({
            operation: notifications
              ? "update Commit Overflow reminders"
              : "read Commit Overflow progress",
            detail: messageOf(cause),
          }),
      });
    },
  };
}
