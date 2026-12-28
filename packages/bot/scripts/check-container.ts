/** @fileoverview Boot the production image on an internal Docker network with only a test Redis peer. */
import { spyOn } from "bun:test";
import assert from "node:assert/strict";

import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import { jsonCodec, wireNull } from "@repo/shared/json";
import { BOT_ROUTES } from "@repo/shared/wire";
import { Result } from "better-result";
import { REST, Routes, SnowflakeUtil } from "discord.js";
import sharp from "sharp";
import { z } from "zod";

const applicationId = "123456789012345678";
const commandId = "123456789012345679";
const interactionId = "123456789012345680";
const port = 8080;
const base = "http://127.0.0.1:" + port;
const apiToken = "gateway-fixture";
const channelId = "123456789012345681";
const user = { id: "123456789012345682", username: "Tester", discriminator: "0001" };
const callbacks: unknown[] = [];
const channels = Array.from({ length: 4 }, (_, index) => ({
  id: SnowflakeUtil.generate().toString(),
  name: "test-" + index,
  type: 0,
  guild_id: DISCORD_GUILD_ID,
  permission_overwrites: [],
}));
const dm = { id: SnowflakeUtil.generate().toString(), type: 1, recipients: [user] };
const copies = new Map<string, unknown>();
const reads: string[] = [];
const deletions: string[] = [];
const alerts: unknown[] = [];
const notices: unknown[] = [];
const identified = Promise.withResolvers<(message: string) => void>();
const deadline = setTimeout(() => {
  console.error("Image startup or Discord response timed out");
  process.exit(1);
}, 30_000);

// Discord.js runs its own protocol, login, event handlers and command dispatch.
const packetSchema = jsonCodec(
  z.object({
    op: z.number(),
    d: z.union([z.number(), z.null(), z.object({ token: z.string().optional() })]),
  }),
);
const gateway = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request, server) {
    assert.ok(server.upgrade(request));
  },
  websocket: {
    open(socket) {
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 10_000 } }));
    },
    message(socket, message) {
      const packet = packetSchema.safeParse(message.toString()).data;
      assert.ok(packet);
      if (packet.op === 1) socket.send(JSON.stringify({ op: 11 }));
      if (packet.op === 2 && z.object({ token: z.literal(apiToken) }).safeParse(packet.d).success)
        identified.resolve((payload) => {
          socket.send(payload);
        });
    },
  },
});
const origin = "ws://127.0.0.1:" + gateway.port;

const transport = spyOn(REST.prototype, "request").mockImplementation(async (req) => {
  if (req.fullRoute === "/gateway/bot" && req.method === "GET")
    return {
      url: origin,
      shards: 1,
      session_start_limit: {
        total: 1000,
        remaining: 1000,
        reset_after: 60_000,
        max_concurrency: 1,
      },
    };
  if (
    req.fullRoute === "/interactions/" + interactionId + "/ping-fixture/callback" &&
    req.method === "POST"
  ) {
    callbacks.push(req.body);
    return {};
  }
  if (copies.has(req.fullRoute)) {
    if (req.method === "GET") {
      reads.push(req.fullRoute);
      return copies.get(req.fullRoute);
    }
    if (req.method === "DELETE") {
      deletions.push(req.fullRoute);
      return {};
    }
  }
  if (req.method === "POST") {
    if (req.fullRoute === Routes.channelMessages(DISCORD_IDS.channels.COMMUNITY)) {
      alerts.push(req.body);
      return { id: SnowflakeUtil.generate().toString() };
    }
    if (req.fullRoute === Routes.userChannels()) return dm;
    if (req.fullRoute === Routes.channelMessages(dm.id)) {
      notices.push(req.body);
      return {
        id: SnowflakeUtil.generate().toString(),
        channel_id: dm.id,
        author: { ...user, id: applicationId, bot: true },
        type: 0,
      };
    }
  }
  assert.fail("Unexpected Discord route " + req.fullRoute);
});

/** An edit visible only to the REST recheck must protect all four messages. */
async function checkModeration(send: (payload: string) => void) {
  let sequence = 4;
  const emit = (t: string, d: unknown) => send(JSON.stringify({ op: 0, t, s: sequence++, d }));
  emit("GUILD_CREATE", {
    id: DISCORD_GUILD_ID,
    name: "Test guild",
    channels,
    roles: [],
    members: [],
    emojis: [],
  });
  for (const edited of [true, false]) {
    const author = edited ? { ...user, id: SnowflakeUtil.generate().toString() } : user;
    const expected: string[] = [];
    for (const channel of channels) {
      const post = {
        id: SnowflakeUtil.generate().toString(),
        channel_id: channel.id,
        guild_id: DISCORD_GUILD_ID,
        type: 0,
        author,
        content: "Repeated test message",
        timestamp: new Date().toISOString(),
        edited_timestamp: wireNull,
        attachments: [],
        embeds: [],
        components: [],
        mentions: [],
        mention_roles: [],
        flags: 0,
      };
      const route = Routes.channelMessage(channel.id, post.id);
      copies.set(
        route,
        edited && !expected.length
          ? { ...post, content: "Changed", edited_timestamp: post.timestamp }
          : post,
      );
      expected.push(route);
      emit("MESSAGE_CREATE", post);
    }
    for (let n = 0; n < 100 && !(edited ? alerts.length : notices.length); n++) await Bun.sleep(30);
    assert.deepEqual(reads.splice(0).sort(), expected.sort());
    assert.deepEqual(deletions.splice(0).sort(), edited ? [] : expected);
    assert.equal(alerts.length, edited ? 1 : 2);
    assert.equal(notices.length, Number(!edited));
    const summary = edited ? "No automatic removals" : "Removed 4 of 4 messages";
    assert.ok(
      z
        .object({
          content: z.string().includes(summary),
          allowed_mentions: z.object({ parse: z.tuple([]) }),
        })
        .safeParse(alerts.at(-1)).success,
    );
  }
}

function configure() {
  delete process.env["SKIP_ENV_VALIDATION"];
  Object.assign(process.env, {
    REDIS_URL: "redis://redis:6379",
    PORT: String(port),
    DISCORD_BOT_TOKEN: apiToken,
    DISCORD_BOT_CLIENT_ID: applicationId,
    AGENT_URL: base,
    AGENT_INGRESS_SECRET: "agent",
    BOT_INGRESS_SECRET: "bot",
    VERCEL_API_TOKEN: "fixture",
    DASHBOARD_GLOBAL_CONFIG: "https://global-config.vercel.com/ecfg_local?token=fixture",
    PHACK_TOKEN: "fixture",
    PAYLOAD_CMS_API_KEY: "fixture",
    SHIP_API_KEY: "fixture",
    PHACK_API_KEY: "fixture",
    GROQ_API_KEY: "fixture",
    AI_GATEWAY_API_KEY: "fixture",
    INSTAGRAM_USER_ID: "12345",
    INSTAGRAM_ACCESS_TOKEN: "fixture",
  });
}

function command(sequence: number) {
  return JSON.stringify({
    op: 0,
    s: sequence,
    t: "INTERACTION_CREATE",
    d: {
      type: 2,
      id: interactionId,
      application_id: applicationId,
      token: "ping-fixture",
      version: 1,
      user,
      channel_id: channelId,
      channel: { id: channelId, type: 1 },
      locale: "en-US",
      data: { type: 1, id: commandId, name: "ping", options: [] },
      authorizing_integration_owners: {},
      entitlements: [],
    },
  });
}

const outcome = await Result.tryPromise(async () => {
  configure();
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } })
    .png()
    .toBuffer();
  assert.equal((await sharp(png).metadata()).width, 2);
  await import("../src/instrument.ts");
  const startup = import("../src/index.ts");
  const send = await identified.promise;
  assert.equal((await fetch(base + BOT_ROUTES.health)).status, 503);
  send(
    JSON.stringify({
      op: 0,
      s: 1,
      t: "READY",
      d: {
        v: 10,
        user: { ...user, id: applicationId, username: "Wack fixture", bot: true },
        guilds: [],
        session_id: "local-gateway",
        resume_gateway_url: origin,
        application: { id: applicationId, flags: 0 },
      },
    }),
  );
  await startup;
  const health = await fetch(base + BOT_ROUTES.health);
  assert.equal(health.status, 200);
  assert.ok(z.object({ ready: z.literal(true) }).safeParse(await health.json()).success);
  for (const route of [BOT_ROUTES.render, BOT_ROUTES.parked, BOT_ROUTES.scheduled]) {
    const result = await fetch(base + route, { method: "POST", body: "{}" });
    assert.equal(result.status, 401);
  }
  send(command(2));
  send(command(3));
  for (let n = 0; n < 100 && !callbacks.length; n++) await Bun.sleep(30);
  await Bun.sleep(100);
  assert.equal(callbacks.length, 1);
  const reply = z.object({
    type: z.literal(4),
    data: z.object({ content: z.string().startsWith("pong") }),
  });
  assert.ok(reply.safeParse(callbacks[0]).success);
  await checkModeration(send);
  const { shutdown } = await import("../src/framework/lifecycle.ts");
  assert.deepEqual(await shutdown("image-check"), []);
  console.info(
    "Production gateway passed login, readiness, callback authentication, /ping replay, moderation, PNG and shutdown checks",
  );
});
clearTimeout(deadline);
await gateway.stop(true);
transport.mockRestore();
if (Result.isError(outcome)) {
  console.error(outcome.error.cause);
  process.exit(1);
}
process.exit(0);
