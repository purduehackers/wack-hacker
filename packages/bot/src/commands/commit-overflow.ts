import { DISCORD_IDS } from "@repo/shared/discord";
import { messageOf, Transient } from "@repo/shared/errors";
import { isOptedOut } from "@repo/shared/privacy";
import type { RedisClient } from "@repo/shared/redis";
import { Result } from "@repo/shared/result";
import { MessageFlags, SlashCommandBuilder } from "discord.js";
import { z } from "zod";

import type { SlashCommand } from "../framework/commands.ts";
import { signedRequest, SITE } from "../integrations/commit-overflow.ts";

export const builder = new SlashCommandBuilder();
builder
  .setName("commit-overflow")
  .setDescription("Winter project activity")
  .addSubcommand((sub) =>
    sub
      .setName("view")
      .setDescription("See your project and progress toward the badge")
      .addUserOption((opt) =>
        opt.setName("user").setDescription("Look up a builder’s public project"),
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
async function progress(owner: string, secret: string) {
  const response = await fetch(SITE + "/api/discord", {
    ...signedRequest(JSON.stringify({ action: "view", owner }), secret),
    redirect: "error",
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw new Error(`Commit Overflow returned ${response.status}`);
  const data = stats.parse(await response.json());
  if (!data)
    return `No public project yet. Start a thread in <#${DISCORD_IDS.channels.COMMIT_OVERFLOW}>.`;
  const badge =
    data.days >= data.goal
      ? "Badge earned!"
      : `${data.goal - data.days} more day${data.goal - data.days === 1 ? "" : "s"} to earn the badge.`;
  return `${SITE}/@${data.handle}\n${data.updates} update${data.updates === 1 ? "" : "s"} across ${data.days} day${data.days === 1 ? "" : "s"}. ${badge}`;
}
export function commitCommand(redis: RedisClient, secret: string | undefined): SlashCommand {
  return {
    builder,
    execute: async (interaction) => {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      return Result.tryPromise({
        try: async () => {
          const owner = interaction.options.getUser("user")?.id ?? interaction.user.id;
          let body = "Commit Overflow sync is currently off.";
          if (secret) {
            if (await isOptedOut(redis, owner))
              body =
                owner === interaction.user.id
                  ? "Wack Hacker publishing is off. Check /privacy view."
                  : "No public project available.";
            else body = await progress(owner, secret);
          }
          await interaction.editReply({ content: body, allowedMentions: { parse: [] } });
        },
        catch: (cause) =>
          new Transient({ operation: "read Commit Overflow progress", detail: messageOf(cause) }),
      });
    },
  };
}
