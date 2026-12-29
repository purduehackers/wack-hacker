/** @fileoverview Project cards, publication markers, opt-in reminders and private portfolio reads. */

import { Result } from "better-result";
import { MessageFlags, SlashCommandBuilder } from "discord.js";
import type { ChatInputCommandInteraction, InteractionEditReplyOptions, User } from "discord.js";
import { z } from "zod";

import type { Settings } from "../../settings.ts";
import { commitEnabled } from "../commit.ts";
import { profileSchema, projectEmbed } from "../core/commit-overflow-card.ts";
import type { Profile } from "../core/commit-overflow-card.ts";
import { remindersEnabled, setReminders } from "../core/commit-overflow.ts";
import { DISCORD_IDS, UserRole, roleAtLeast } from "../core/discord/index.ts";
import { messageOf, Transient } from "../core/errors.ts";
import { isOptedOut } from "../core/privacy.ts";
import type { RedisClient } from "../core/redis/client.ts";
import type { CommandRuntime, SlashCommand } from "../framework/commands.ts";
import { avatar, avatarCommand } from "../integrations/commit-overflow-avatar.ts";
import { markUpdate } from "../integrations/commit-overflow-marker.ts";
import { portfolio } from "../integrations/commit-overflow-portfolio.ts";
import { signedRequest, SITE } from "../integrations/commit-overflow.ts";
import { roleOf } from "../utils/roles.ts";

export const builder = new SlashCommandBuilder();
builder
  .setName("commit-overflow")
  .setDescription("Winter project activity")
  .addSubcommand(avatarCommand)
  .addSubcommand((sub) =>
    sub.setName("progress").setDescription("Check this season’s community progress"),
  )
  .addSubcommand((sub) =>
    sub.setName("updates").setDescription("See your five latest published project updates"),
  )
  .addSubcommand((sub) =>
    sub
      .setName("view")
      .setDescription("See your project card and progress toward the badge")
      .addUserOption((opt) =>
        opt.setName("user").setDescription("Admins can look up another builder’s card"),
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

for (const operation of ["save", "unsave"] as const) {
  builder.addSubcommand((sub) =>
    sub
      .setName(operation)
      .setDescription(
        operation === "save"
          ? "Mark an owner update for publication. Defaults to the latest unmarked update"
          : "Withdraw an owner update. Defaults to the latest marked update",
      )
      .addStringOption((opt) =>
        opt
          .setName("message")
          .setDescription("Discord message ID or link in this project thread")
          .setMinLength(17)
          .setMaxLength(150),
      )
      .addBooleanOption((opt) =>
        opt
          .setName("rehearse")
          .setDescription(
            "Try a specific update in an organizer thread without publishing or reacting",
          ),
      ),
  );
}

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
  readonly legacyView?: boolean;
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
  legacyView: boolean,
): Promise<Result<Found, Transient>> {
  const result = await Result.tryPromise({
    try: async (): Promise<Result<Found, Transient>> => {
      const profile = await read({ action: "profile", owner }, secret, request);
      // Older deployments reject the profile action as a malformed snapshot.
      const legacy = legacyView && profile.status === 400;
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
  if (!deps.secret)
    return Result.ok({
      content:
        "I can’t reach the Commit Overflow project directory. Your notification preferences are still available.",
    });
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
  const result = await lookup(target.id, deps.secret, deps.fetch ?? fetch, deps.legacyView ?? true);
  if (Result.isError(result)) return Result.err(result.error);
  const revoked = await Result.tryPromise({
    try: () => isOptedOut(deps.redis, target.id),
    catch: readError,
  });
  if (Result.isError(revoked)) return Result.err(revoked.error);
  if (revoked.value) return Result.ok({ content: "No public project available." });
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

interface Credentials {
  reader: string | undefined;
  publisher: string | undefined;
}

interface Session extends Credentials {
  redis: RedisClient;
  config: Settings;
  runtime: CommandRuntime;
}

async function commandReply(
  operation: string,
  interaction: ChatInputCommandInteraction,
  session: Session,
): Promise<Result<InteractionEditReplyOptions, Transient>> {
  const { redis, reader, publisher, config, runtime } = session;
  const user = interaction.user.id;
  switch (operation) {
    case "notifications": {
      const enable = interaction.options.getBoolean("enable") ?? undefined;
      const state = await notificationsReply(user, enable, redis);
      const content = commitEnabled(config, publisher)
        ? state
        : state.split(".")[0] +
          ". This setting applies only to this bot. Wack Hacker manages the live forum separately.";
      return Result.ok({ content });
    }
    case "avatar":
      return Result.ok(await avatar(interaction, redis));
    case "progress":
    case "updates": {
      if (!reader)
        return Result.ok({ content: "I can’t reach the Commit Overflow project directory." });
      const data = await portfolio(operation, user, { redis, secret: reader });
      return Result.isError(data) ? Result.err(data.error) : Result.ok({ content: data.value });
    }
    case "save":
    case "unsave":
      return Result.ok({
        content: await markUpdate(interaction, operation, {
          redis,
          config,
          runtime,
          secret: publisher,
        }),
      });
    case "view": {
      const viewer = { id: user, role: roleOf(interaction) };
      const target = owner(interaction.options.getUser("user") ?? interaction.user);
      return viewReply(viewer, target, { redis, secret: reader, legacyView: reader === publisher });
    }
    default:
      return Result.ok({ content: "I don’t recognize this Commit Overflow command." });
  }
}

/** Build the Commit Overflow slash command for this Discord client. */
export function commitCommand(
  redis: RedisClient,
  credentials: Credentials,
  config: Settings,
): SlashCommand {
  return {
    builder,
    execute: async (interaction, runtime) => {
      const operation = interaction.options.getSubcommand();
      const result = await Result.tryPromise({
        try: async (): Promise<Result<void, Transient>> => {
          if (!runtime || !(await runtime.renew())) return Result.ok();
          if (!interaction.deferred)
            await interaction.deferReply(
              operation === "view" && credentials.reader ? {} : { flags: MessageFlags.Ephemeral },
            );
          if (!(await runtime.renew())) return Result.ok();
          const reply = await commandReply(operation, interaction, {
            redis,
            ...credentials,
            config,
            runtime,
          });
          if (Result.isError(reply)) return Result.err(reply.error);
          if (!(await runtime.renew())) return Result.ok();
          await interaction.editReply({ ...reply.value, allowedMentions: { parse: [] } });
          return Result.ok();
        },
        catch: (cause) =>
          new Transient({
            operation: "Commit Overflow " + operation,
            detail: messageOf(cause),
          }),
      });
      return Result.flatten(result);
    },
  };
}
