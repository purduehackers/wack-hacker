/** @fileoverview A public season summary and a private read of the caller's published updates. */
import { Result } from "better-result";
import { z } from "zod";

import { profileSchema } from "../../shared/core/commit-overflow-card.ts";
import { DISCORD_GUILD_ID, DISCORD_IDS } from "../../shared/core/discord/index.ts";
import { Transient } from "../../shared/core/errors.ts";
import { isOptedOut } from "../../shared/core/privacy.ts";
import type { RedisClient } from "../../shared/core/redis/client.ts";
import { discordId } from "../../shared/discord-ids.ts";
import { eventFeed } from "../../shared/event-feed.ts";
import { signedRequest, SITE } from "./commit-overflow.ts";

interface PortfolioDeps {
  redis: Pick<RedisClient, "sismember">;
  secret: string | undefined;
  fetch?: typeof fetch;
}

const count = z.int().nonnegative();
const activity = z.strictObject({ day: z.iso.date(), updates: count });
const dates = {
  season: z.string().regex(/^\d{4}$/u),
  start: z.iso.date(),
  end: z.iso.date(),
  today: z.iso.date(),
};
const community = z.strictObject({
  ...dates,
  goal: z.int().positive(),
  badge: z.int().positive(),
  projects: count,
  builderDays: count,
  updates: count,
  badges: count,
  activity: z.array(activity.extend({ builders: count })).max(366),
  page: z.literal(SITE),
});
const channels = "https://discord.com/channels/" + DISCORD_GUILD_ID + "/";
const entry = profileSchema.shape.recent.element.strict().extend({
  message: discordId,
  posted: z.int().positive(),
  day: z.iso.date(),
  content: z.string().max(280),
});
const profile = profileSchema
  .strict()
  .extend({
    ...dates,
    thread: discordId,
    handle: z.string().regex(/^[a-z0-9_.-]{1,64}$/u),
    activity: z.array(activity).max(366),
    recent: z.array(entry).max(5),
  })
  .refine(
    (item) =>
      item.page === SITE + "/@" + item.handle &&
      item.threadUrl === channels + item.thread &&
      item.start <= item.end &&
      item.recent.every(
        (post) =>
          post.day >= item.start &&
          post.day <= item.end &&
          post.day <= item.today &&
          post.link === item.threadUrl + "/" + post.message,
      ),
  );

function failed() {
  return new Transient({
    operation: "read Commit Overflow",
    detail: "Could not verify the portfolio response",
  });
}

function progress(data: unknown) {
  const totals = community.safeParse(data).data;
  if (!totals || totals.start > totals.end) return Result.err(failed());
  const percent = Math.min(100, Math.round((100 * totals.builderDays) / totals.goal));
  const today = totals.activity.find((row) => row.day === totals.today);
  const lines = [
    "**Commit Overflow " + totals.season + "**",
    `${totals.builderDays}/${totals.goal} builder-days (${percent}%) across ${totals.projects} projects.`,
    `${totals.updates} published updates. ${totals.badges} badges earned for committing on ${totals.badge} days.`,
  ];
  if (today && today.day >= totals.start && today.day <= totals.end)
    lines.push(`Today, ${today.builders} builders posted ${today.updates} updates.`);
  return Result.ok([...lines, SITE].join("\n"));
}

function updates(data: unknown) {
  const result = profile.nullable().safeParse(data);
  if (!result.success) return Result.err(failed());
  const owner = result.data;
  if (!owner)
    return Result.ok(
      `No public project yet. Start a thread in <#${DISCORD_IDS.channels.COMMIT_OVERFLOW}>.`,
    );
  const lines = [
    `[Your Commit Overflow portfolio](${owner.page}) · ${owner.updates} published updates`,
  ];
  if (!owner.recent.length)
    lines.push(
      `Post in [your project thread](${owner.threadUrl}) and react with 🟩 to save an update.`,
    );
  for (const post of owner.recent.toSorted((one, other) => other.posted - one.posted)) {
    // Display only a small plain-text excerpt. Discord handles the links we validated above.
    const excerpt = post.content
      .replace(/[^\p{L}\p{N} ,!?'’-]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
    const description = excerpt ? Array.from(excerpt).slice(0, 100).join("") : "Open this update";
    lines.push(`[${post.day}](${post.link}) · ${description}`);
  }
  return Result.ok(lines.join("\n"));
}

/** The aggregate request carries no user ID. The profile request uses only the signed-in caller. */
export async function portfolio(
  operation: "progress" | "updates",
  userId: string,
  deps: PortfolioDeps,
): Promise<Result<string, Transient>> {
  const secret = deps.secret?.trim();
  if (!secret || secret.length < 32 || !discordId.safeParse(userId).success)
    return Result.err(failed());
  const self = operation === "updates";
  const denied = "Wack Hacker publishing is off. Check `/privacy view`.";
  const read = await Result.tryPromise(async () => {
    if (self && (await isOptedOut(deps.redis, userId))) return Result.ok(denied);
    const body = JSON.stringify(
      self ? { action: "profile", owner: userId } : { action: "community" },
    );
    const request = deps.fetch ?? fetch;
    const response = await request(SITE + "/api/discord", {
      ...signedRequest(body, secret),
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(7000),
    });
    const data = await eventFeed(response, 128_000);
    if (!self) return progress(data);
    if (await isOptedOut(deps.redis, userId)) return Result.ok(denied);
    return updates(data);
  });
  return Result.isError(read) ? Result.err(failed()) : read.value;
}
