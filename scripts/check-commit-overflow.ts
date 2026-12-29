/** @fileoverview Read the live forum with the candidate collector. No gateway login or writes. */
import assert from "node:assert/strict";

import { Result } from "better-result";
import { RedisClient } from "bun";
import { Client, PermissionFlagsBits, REST, Routes, type ThreadChannel } from "discord.js";
import { z } from "zod";

import { commitCredential, commitEnabled, publicForum } from "../community/commit.ts";
import { modes } from "../community/features.ts";
import { dayOf, days } from "../community/integrations/commit-overflow-reminders.ts";
import {
  collectThread,
  isMarker,
  listForumThreads,
  seasonThread,
  signedRequest,
  SITE,
} from "../community/integrations/commit-overflow.ts";
import { channelPolicy, settings } from "../community/settings.ts";
import { readSaveGrant, remindersEnabled } from "../shared/core/commit-overflow.ts";
import { DISCORD_IDS, wackHackerId } from "../shared/core/discord/constants.ts";
import { isOptedOut } from "../shared/core/privacy.ts";
import { redisClient } from "../shared/core/redis/client.ts";
import { botIdentity, guildId } from "../shared/discord-members.ts";

const forum = DISCORD_IDS.channels.COMMIT_OVERFLOW;
const totals = { projects: 0, updates: 0, builderDays: 0, muted: 0, discrepancies: 0 };
const missingStarters = new Map<string, string>();

function discord(token: string) {
  const rest = new REST({ handlerSweepInterval: 0, hashSweepInterval: 0 });
  const client = new Client<true>({
    intents: [],
    rest: {
      async makeRequest(url, options) {
        assert.ok(options.method === "GET" && URL.parse(url)?.origin === "https://discord.com");
        return rest.options.makeRequest(url, { ...options, redirect: "error" });
      },
    },
  });
  client.rest.setToken(token);
  return client;
}

/** Both collectors skip missing starters. Check that Discord confirms deletion and no updates have marks. */
async function emptyThread(thread: ThreadChannel, owner: string) {
  const first = await Result.tryPromise(() =>
    thread.messages.fetch({ message: thread.id, force: true }),
  );
  if (
    Result.isOk(first) ||
    !z.object({ code: z.literal(10_008) }).safeParse(first.error.cause).success
  )
    return false;
  const history = await Result.tryPromise(() =>
    thread.messages.fetch({ limit: 100, cache: false }),
  );
  return (
    Result.isOk(history) &&
    history.value.size < 100 &&
    !history.value.some(
      (message) =>
        message.author.id === owner &&
        message.reactions.cache.some(
          (reaction) =>
            isMarker(reaction.emoji.name ?? undefined, reaction.emoji.id ?? undefined) ||
            (reaction.emoji.name === "✅" && reaction.me),
        ),
    )
  );
}

async function inspect(client: Client<true>, socket: RedisClient) {
  const redis = redisClient(socket);
  const self = botIdentity.parse(await client.rest.get(Routes.user()));
  assert.equal(self.id, wackHackerId);
  // REST-only Discord.js clients do not receive READY or its application emoji cache.
  Object.assign(client, { user: self, application: { emojis: { cache: new Map() } } });
  const enrollment = await Result.tryPromise(async () => {
    const guild = await client.guilds.fetch(guildId);
    const bot = await guild.members.fetch(self.id);
    const role = guild.roles.cache.get(DISCORD_IDS.roles.COMMIT_OVERFLOW);
    return (
      role &&
      !role.managed &&
      bot.permissions.has(PermissionFlagsBits.ManageRoles) &&
      bot.roles.highest.comparePositionTo(role) > 0
    );
  });
  assert.ok(Result.isOk(enrollment) && enrollment.value);
  assert.ok(await publicForum(client));
  const listed = await listForumThreads(client);
  assert.ok(Result.isOk(listed));
  const builders = new Set<string>();
  async function check(thread: ThreadChannel) {
    const scan = await collectThread(
      thread,
      (owner) => isOptedOut(redis, owner),
      false,
      (message) => readSaveGrant(redis, message),
    );
    if (scan.isErr()) {
      totals.discrepancies++;
      return;
    }
    if (!scan.value) {
      const id = thread.ownerId;
      if (
        id &&
        !(await isOptedOut(redis, id)) &&
        (await emptyThread(thread, id)) &&
        !builders.has(id)
      ) {
        builders.add(id);
        missingStarters.set(id, thread.id);
      } else totals.discrepancies++;
      return;
    }
    const { snapshot, historyRows } = scan.value;
    const { owner } = snapshot;
    const eligible = snapshot.posts.filter((post) => days.includes(dayOf(post.posted)));
    const acknowledged = new Set(
      historyRows
        .filter((message) => message.author.id === owner && message.reactions.cache.get("✅")?.me)
        .map((message) => message.id),
    );
    if (
      acknowledged.size !== eligible.length ||
      eligible.some((post) => !acknowledged.has(post.message)) ||
      builders.has(owner)
    )
      totals.discrepancies++;
    builders.add(owner);
    totals.projects++;
    totals.updates += eligible.length;
    totals.builderDays += new Set(eligible.map((post) => dayOf(post.posted))).size;
    if (!(await remindersEnabled(redis, owner))) totals.muted++;
  }
  const selected = listed.value.filter(seasonThread);
  for (let index = 0; index < selected.length; index += 3) {
    assert.ok(await publicForum(client));
    await Promise.all(selected.slice(index, index + 3).map(check));
  }
  assert.ok(await publicForum(client));
  console.info("Discord", { ...totals, missingStarters: missingStarters.size });
  assert.ok(totals.projects > 0 && !totals.discrepancies);
}

async function query(
  secret: string,
  input: { action: "community" } | { action: "view" | "profile"; owner: string },
) {
  const verified = await Result.tryPromise(async (): Promise<unknown> => {
    const reply = await fetch(SITE + "/api/discord", {
      ...signedRequest(JSON.stringify(input), secret),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    assert.ok(reply.ok);
    return reply.json();
  });
  assert.ok(Result.isOk(verified));
  return verified.value;
}

async function verifySite(secret: string, socket: RedisClient) {
  // Only the writer can perform a legacy view. Use our own bot ID, never a member's.
  await query(secret, { action: "view", owner: wackHackerId });
  for (const [owner, thread] of missingStarters) {
    assert.ok(!(await isOptedOut(redisClient(socket), owner)));
    const data = await query(secret, { action: "profile", owner });
    assert.ok(
      z.object({ thread: z.literal(thread), updates: z.literal(0) }).safeParse(data).success,
    );
  }
  const body = await query(secret, { action: "community" });
  assert.ok(
    z
      .object({
        projects: z.literal(totals.projects + missingStarters.size),
        updates: z.literal(totals.updates),
        builderDays: z.literal(totals.builderDays),
      })
      .safeParse(body).success,
  );
}

const scanOnly = process.argv.includes("--scan");
let stage = "production Discord identity and Redis";
const checked = await Result.tryPromise(async () => {
  const env = process.env;
  assert.ok(env.DISCORD_BOT_CLIENT_ID === wackHackerId && env.DISCORD_BOT_TOKEN && env.REDIS_URL);
  const client = discord(env.DISCORD_BOT_TOKEN);
  const socket = new RedisClient(env.REDIS_URL);
  try {
    assert.ok(await socket.exists("wack:bot-sandbox:fence:v1"));
    stage = "Discord snapshot and acknowledged markers";
    await inspect(client, socket);
    if (scanOnly) return;
    stage = "live forum, command permissions and writer credential";
    const config = settings.parse(env);
    const secret = commitCredential(config);
    assert.ok(secret && commitEnabled(config, secret));
    assert.equal(modes(config.COMMUNITY_CHANNEL_MODES, forum).commands, "live");
    const policy = channelPolicy(forum, config);
    assert.ok(
      policy.capabilities.includes("public.read") && policy.capabilities.includes("public.create"),
    );
    stage = "publisher authentication and public site totals";
    await verifySite(secret, socket);
    stage = "legacy supervisor and running sandbox";
    assert.notEqual(env.BOT_SANDBOX_ENABLED, "true");
    assert.ok(!(await socket.exists("wack:bot-sandbox:supervisor:v1")));
    const active = await socket.get("wack:bot-sandbox:active:v1");
    if (active) {
      const parsed = Result.try((): unknown => JSON.parse(active));
      assert.ok(Result.isOk(parsed));
      const prior = z.object({ expiresAt: z.iso.datetime() }).safeParse(parsed.value).data;
      assert.ok(prior && Date.parse(prior.expiresAt) < Date.now());
    }
  } finally {
    socket.close();
    await client.destroy();
  }
});
if (Result.isError(checked)) {
  console.error("Commit Overflow cutover blocked at", stage);
  process.exitCode = 1;
} else
  console.info(
    scanOnly
      ? "Discord scan only. Cutover readiness unchecked."
      : "Commit Overflow preflight passed",
  );
