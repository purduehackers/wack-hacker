/**
 * @fileoverview Start the health server before login so the supervisor can distinguish a slow login from an unreachable bot.
 * Exit if login fails so the host can restart with backoff.
 * Handlers and schedules need a ready gateway. Advertise readiness only after recovery and registration.
 */

import { readSaveGrant } from "@repo/shared/commit-overflow";
import { createConversationStore, type ConversationStore } from "@repo/shared/conversations";
import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { messageOf } from "@repo/shared/errors";
import { isOptedOut } from "@repo/shared/privacy";
import { getRedis } from "@repo/shared/redis";
import type { RedisClient } from "@repo/shared/redis";
import * as Sentry from "@sentry/bun";
import { Result } from "better-result";
import { Events } from "discord.js";
import type { Client } from "discord.js";

import { parseExecutionTargets } from "./agent/execution-targets.ts";
import { createHitlInteractionHandler } from "./agent/hitl/interaction.ts";
import type { HitlInteractionHandler } from "./agent/hitl/interaction.ts";
import { createDiscordRest } from "./agent/render/discord-rest.ts";
import {
  createWorkCardInteractionHandler,
  type WorkCardInteractionHandler,
} from "./agent/render/work-card-interaction.ts";
import { createRoutedAgentClient } from "./agent/routed-client.ts";
import { createScheduledDiscordAdapter } from "./agent/scheduled.ts";
import { createTurnMessageStore } from "./agent/turn-messages.ts";
import { buildCommands } from "./commands/index.ts";
import { env } from "./env.ts";
import { buildEventHandlers } from "./events/index.ts";
import type { SlashCommand } from "./framework/commands.ts";
import { createDeduplicator } from "./framework/dedup.ts";
import { dispatchInteraction } from "./framework/dispatch.ts";
import { attachEventRouter } from "./framework/events.ts";
import { connect, createClient } from "./framework/gateway.ts";
import { installSignalHandlers, onShutdown, shutdown } from "./framework/lifecycle.ts";
import { consoleReporter } from "./framework/observability.ts";
import { startScheduler } from "./framework/schedules.ts";
import { startServer } from "./framework/server.ts";
import { createCmsClient } from "./integrations/cms.ts";
import { catchUpReminders } from "./integrations/commit-overflow-reminders.ts";
import {
  bridgeFor,
  attachPreviewRecovery,
  attachDelegatedMarks,
} from "./integrations/commit-overflow.ts";
import { buildSchedules } from "./schedules/index.ts";
import { createConversationFlow } from "./utils/conversation/index.ts";
import { welcomeAgent } from "./welcome/agent.ts";
import { requestEmail } from "./welcome/email.ts";
import { attachWelcome } from "./welcome/index.ts";

function attachInteractionDispatcher(
  client: ReturnType<typeof createClient>,
  commands: readonly SlashCommand[],
  hitl: HitlInteractionHandler,
  workCard: WorkCardInteractionHandler,
  redis: RedisClient,
): void {
  client.on(Events.InteractionCreate, async (interaction) => {
    const dispatched = await Result.tryPromise(() =>
      dispatchInteraction(interaction, {
        commands,
        reporter: consoleReporter,
        hitl,
        workCard,
        redis,
      }),
    );
    if (Result.isError(dispatched)) {
      consoleReporter.captureDefect(dispatched.error.cause, { op: "interaction.dispatch" });
    }
  });
}

function agentFor(store: ConversationStore) {
  const secret = env.AGENT_INGRESS_SECRET;
  if (env.AGENT_EXECUTION_TARGETS === undefined)
    return createRoutedAgentClient({ store, secret, baseUrl: env.AGENT_URL });
  const parsed = parseExecutionTargets(env.AGENT_EXECUTION_TARGETS);
  if (Result.isError(parsed)) {
    console.error(`startup aborted: ${messageOf(parsed.error)}`);
    process.exit(1);
  }
  return createRoutedAgentClient({ store, secret, config: parsed.value });
}

function createConversationSeam(
  client: ReturnType<typeof createClient>,
  redis: RedisClient,
  conversations: ConversationStore,
  commands: readonly SlashCommand[],
) {
  const flow = createConversationFlow({
    eve: agentFor(conversations),
    store: conversations,
    rest: createDiscordRest(client.rest),
    turnMessages: createTurnMessageStore(redis),
    schedules: createScheduledDiscordAdapter({ client }),
    reporter: consoleReporter,
  });
  const hitl = createHitlInteractionHandler({
    flow,
    renders: conversations.renders,
    challenges: conversations.authorizationChallenges,
    reporter: consoleReporter,
    guildId: DISCORD_GUILD_ID,
  });
  const workCard = createWorkCardInteractionHandler({
    flow,
    renders: conversations.renders,
    cancellations: conversations.cancellations,
    reporter: consoleReporter,
    guildId: DISCORD_GUILD_ID,
  });
  attachInteractionDispatcher(client, commands, hitl, workCard, redis);
  return flow;
}

function startCommitOverflow(
  ready: Client<true>,
  redis: RedisClient,
  commitBridge: ReturnType<typeof bridgeFor>,
) {
  if (commitBridge?.preview) attachPreviewRecovery(ready, commitBridge);
  if (commitBridge) attachDelegatedMarks(ready, commitBridge);
  if (commitBridge)
    catchUpReminders(ready, commitBridge, redis, (cause) =>
      consoleReporter.captureDefect(cause, { op: "commit-overflow.remind" }),
    );
}

function logStartupSummary(input: {
  readonly userTag: string;
  readonly commandCount: number;
  readonly handlerCount: number;
  readonly nextRuns: ReadonlyMap<string, Date | undefined>;
}): void {
  const upcoming = [...input.nextRuns]
    .map(([name, next]) => `${name}=${next?.toISOString() ?? "never"}`)
    .join(" ");
  console.info(`logged in as ${input.userTag}`);
  console.info(
    `${input.commandCount} command(s), ${input.handlerCount} event handler(s), ` +
      `${input.nextRuns.size} schedule(s)${upcoming === "" ? "" : `: ${upcoming}`}`,
  );
}

function configuredCommands(redis: RedisClient) {
  const built = buildCommands({
    badgesUrl: env.BADGES_URL,
    badgesSecret: env.BADGES_API_SECRET,
    badgesChannelId: env.BADGES_CHANNEL_ID,
    commitSecret: env.COMMIT_OVERFLOW_SECRET,
    redis,
    phackToken: env.PHACK_TOKEN,
    phackUrl: env.PHACK_URL,
    vercelToken: env.VERCEL_API_TOKEN,
    dashboardGlobalConfig: env.DASHBOARD_GLOBAL_CONFIG,
    cmsApiKey: env.PAYLOAD_CMS_API_KEY,
    reporter: consoleReporter,
  });
  if (Result.isError(built)) {
    console.error(`startup aborted: ${messageOf(built.error)}`);
    process.exit(1);
  }
  return built.value;
}

function configuredSchedules(redis: RedisClient) {
  return buildSchedules({
    badgesUrl: env.BADGES_URL,
    badgesSecret: env.BADGES_API_SECRET,
    badgesChannelId: env.BADGES_CHANNEL_ID,
    commitSecret: env.COMMIT_OVERFLOW_SECRET,
    redis,
    cmsApiKey: env.PAYLOAD_CMS_API_KEY,
    socials: { accountId: env.INSTAGRAM_USER_ID, token: env.INSTAGRAM_ACCESS_TOKEN },
  });
}

function configuredGateway(redis: RedisClient) {
  const client = createClient(env.WELCOME_ENABLED);
  const schedules = [...configuredSchedules(redis)];
  if (env.WELCOME_ENABLED)
    schedules.push(
      ...attachWelcome(client, {
        redis,
        requestEmail,
        agent: welcomeAgent(env.AGENT_URL, env.AGENT_INGRESS_SECRET, consoleReporter),
        reporter: consoleReporter,
        cms: createCmsClient({ apiKey: env.PAYLOAD_CMS_API_KEY }),
      }),
    );

  return { client, schedules };
}

async function main(): Promise<void> {
  installSignalHandlers();
  // Registered first so reverse-order shutdown flushes Sentry last.
  onShutdown("sentry", async () => {
    await Sentry.close(5_000);
  });

  // These HTTP clients make no connection before the callback server binds.
  const redis = getRedis({
    url: env.REDIS_URL,
  });

  const { client, schedules } = configuredGateway(redis);
  const commands = configuredCommands(redis);

  let operationalReady = false;
  const conversations = createConversationStore({ redis });
  const flow = createConversationSeam(client, redis, conversations, commands);

  // Reports ready: false until the gateway connects.
  startServer({
    port: env.PORT,
    client,
    conversations: flow,
    ingressSecret: env.BOT_INGRESS_SECRET,
    operationalReady: () => operationalReady,
  });

  const connected = await connect(client, {
    token: env.DISCORD_BOT_TOKEN,
    onError: (error, context) => consoleReporter.captureDefect(error, context),
  });

  if (Result.isError(connected)) {
    console.error(`startup aborted: ${messageOf(connected.error)}`);
    await shutdown("startup-failure");
    process.exit(1);
  }

  const ready = connected.value;
  // Stop new admissions and drain paint while the gateway still owns its REST token.
  onShutdown("conversation-flow", () => flow.stop());
  const recovered = await Result.tryPromise({
    try: () => flow.start(),
    catch: (cause) => cause,
  });
  if (Result.isError(recovered)) {
    consoleReporter.captureDefect(recovered.error, { op: "agent.router.startup-recovery" });
    await shutdown("startup-recovery-failure");
    process.exit(1);
  }

  const commitBridge = bridgeFor(
    env.COMMIT_OVERFLOW_SECRET,
    env.COMMIT_OVERFLOW_PREVIEW,
    (id) => isOptedOut(redis, id),
    (message) => readSaveGrant(redis, message),
  );
  const handlers = buildEventHandlers({
    commitBridge,
    redis,
    agent: flow,
    reporter: consoleReporter,
    cmsApiKey: env.PAYLOAD_CMS_API_KEY,
    shipApiKey: env.SHIP_API_KEY,
    dashboardApiUrl: env.PHACK_API_URL,
    dashboardApiToken: env.PHACK_API_KEY,
    groqApiKey: env.GROQ_API_KEY,
    vercelToken: env.VERCEL_API_TOKEN,
  });
  attachEventRouter(ready, {
    handlers,
    reporter: consoleReporter,
    dedup: createDeduplicator(redis),
  });

  startCommitOverflow(ready, redis, commitBridge);
  const scheduler = startScheduler({
    schedules,
    client: ready,
    reporter: consoleReporter,
    redis,
  });
  onShutdown("scheduler", () => scheduler.stop());
  operationalReady = true;

  logStartupSummary({
    userTag: ready.user.tag,
    commandCount: commands.length,
    handlerCount: handlers.length,
    nextRuns: scheduler.nextRuns,
  });
}

await main();
