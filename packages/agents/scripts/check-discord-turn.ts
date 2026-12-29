/**
 * @fileoverview Send two Discord messages through the compiled Eve server and real Redis queue.
 * A loopback model streams deterministic answers. Only the second request can see the first answer.
 */
import assert from "node:assert/strict";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createConversationStore, type ConversationStore } from "@repo/shared/conversations";
import { messageOf } from "@repo/shared/errors";
import {
  BOT_ROUTES,
  decodeParkedPayload,
  decodeRenderWakePayload,
  type MessagePayload,
  type ParkedPayload,
} from "@repo/shared/wire";
import { Result } from "better-result";
import { json, z } from "zod";

import { localAgent, startAgent } from "../../bot/scripts/local-agent.ts";
import {
  createRoutedAgentClient,
  type ConversationAgentClient,
} from "../../bot/src/agent/routed-client.ts";
import { createProbe, probeMessage } from "../../shared/scripts/probe.ts";
import {
  dispatchExecutionKey,
  executionKey,
  taskControlKey,
} from "../../shared/src/conversations/keys.ts";
import identity from "../agent/instructions/identity.md" with { type: "text" };
import soul from "../agent/instructions/soul.md" with { type: "text" };
import { turnTokenKey } from "../agent/lib/telemetry.ts";
import { startLibsqlFixture } from "./tests/libsql-http.ts";

const firstReply = "The fixture picked a blue lantern.";
const secondReply = "The earlier lantern was blue.";
const loopback = "127.0.0.1";

function snowflake() {
  return "99" + Bun.hash(crypto.randomUUID()).toString().padStart(18, "0").slice(-18);
}

function streamReply(delta: string) {
  const frames = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta },
    { type: "text-end", id: "text" },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 13, noCache: 13, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 7, text: 7, reasoning: 0 },
      },
    },
  ];
  return new Response(frames.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

const modelRequest = z.object({
  prompt: z.array(z.object({ role: z.string(), content: json() })),
});

function callbacks() {
  const botSecret = crypto.randomUUID();
  const prompts: z.output<typeof modelRequest>["prompt"][] = [];
  const parked = new Map<string, ParkedPayload>();
  const rendered = new Set<string>();
  const listener = Bun.serve({
    hostname: loopback,
    port: 0,
    async fetch(request) {
      const path = URL.parse(request.url)?.pathname;
      const token = request.headers.get("authorization");
      const body = await Result.tryPromise(async (): Promise<unknown> => request.json());
      if (Result.isError(body)) return new Response("Invalid payload", { status: 400 });
      if (path === "/model" && token === "Bearer offline") {
        const parsed = modelRequest.safeParse(body.value);
        if (!parsed.success) return new Response("Invalid model request", { status: 400 });
        const { prompt } = parsed.data;
        prompts.push(prompt);
        const recalled = prompt.some(
          ({ role, content }) =>
            role === "assistant" && JSON.stringify(content).includes(firstReply),
        );
        return streamReply(recalled ? secondReply : firstReply);
      }
      if (token !== "Bearer " + botSecret) return new Response("Unauthorized", { status: 401 });
      if (path === BOT_ROUTES.parked) {
        const result = decodeParkedPayload(body.value);
        if (Result.isOk(result)) parked.set(result.value.dispatchId, result.value);
      } else if (path === BOT_ROUTES.render) {
        const result = decodeRenderWakePayload(body.value);
        if (Result.isOk(result)) rendered.add(result.value.dispatchId);
      }
      return Response.json({ ok: true });
    },
  });
  return {
    botUrl: listener.url.origin,
    botSecret,
    prompts,
    parked,
    rendered,
    async [Symbol.asyncDispose]() {
      await listener.stop(true);
    },
  };
}

interface Scenario {
  store: ConversationStore;
  client: ConversationAgentClient;
  bot: ReturnType<typeof callbacks>;
  probe: ReturnType<typeof createProbe>;
  extra: Set<string>;
}

async function turn(scenario: Scenario, message: MessagePayload, reply: string) {
  const { store, client, bot, probe, extra } = scenario;
  const { continuationKey } = message;
  const ready = await client.prepareContinuation({ continuationKey });
  assert.ok(Result.isOk(ready), Result.isError(ready) ? ready.error.message : "route unavailable");
  await store.delivery.enqueue(message);
  const claimed = await store.delivery.claim(continuationKey);
  assert.ok(Result.isOk(claimed) && claimed.value, "Missing queued Discord delivery");
  const { payload } = claimed.value;
  const { dispatchId } = payload;
  probe.minted.add(dispatchId);
  extra.add(taskControlKey(dispatchId));
  extra.add(dispatchExecutionKey(dispatchId));
  const sent = await client.sendMessage(payload);
  assert.ok(
    Result.isOk(sent),
    Result.isError(sent) ? sent.error.message : "missing acknowledgement",
  );
  const { sessionId } = sent.value;
  const deadline = Date.now() + 20_000;
  while (!bot.parked.has(dispatchId) && Date.now() < deadline) await Bun.sleep(50);
  const parked = await store.deliveries.parked(continuationKey);
  assert.ok(parked, "Missing durable parked marker for " + dispatchId);
  const counter = turnTokenKey(sessionId, parked.eveTurnId);
  extra.add(counter);
  extra.add(counter + ":events");
  assert.equal(parked.sessionId, sessionId);
  assert.equal(parked.messageId, message.messageId);
  assert.equal(parked.dispatchId, dispatchId);
  assert.deepEqual(bot.parked.get(dispatchId), parked);
  assert.ok(bot.rendered.has(dispatchId), "No live render callback");
  const frame = await store.renders.intent(dispatchId);
  assert.ok(Result.isOk(frame) && frame.value);
  const intent = frame.value;
  assert.equal(intent.phase, "completed");
  assert.equal(intent.text, reply);
  assert.equal(intent.eveTurnId, parked.eveTurnId);
  assert.ok(intent.revision >= 2, "Expected streaming and terminal frames");
  assert.ok(intent.footer?.includes("20 tokens"));
  assert.equal(await store.delivery.complete(parked), "pending");
  const claimToken = await store.render.claim(dispatchId);
  assert.ok(claimToken);
  const result = await store.render.complete({
    dispatchId,
    claimToken,
    projection: { anchorMessageId: snowflake(), overflow: [] },
    appliedRevision: intent.revision,
    terminal: true,
  });
  assert.equal(result, "caught-up");
  assert.equal(await store.delivery.complete(parked), "completed");
  return parked;
}

const result = await Result.tryPromise(async () => {
  const redisUrl = process.env["REDIS_TEST_URL"];
  assert.ok(
    redisUrl && /^redis:\/\/127\.0\.0\.1:\d+(?:\/\d*)?$/u.test(redisUrl),
    "Set REDIS_TEST_URL to a disposable loopback Redis instance",
  );
  process.env["REDIS_URL"] = redisUrl;
  const continuationKey = snowflake();
  const userId = snowflake();
  const ids = { continuationKey, userId, messageId: snowflake() };
  const first = probeMessage(ids, "Pick a lantern color.");
  const second = probeMessage({ ...ids, messageId: snowflake() }, "What color did you pick?");
  second.kind = "followup";
  await using probe = createProbe(continuationKey);
  const store = createConversationStore({ redis: probe.redis });
  await using dir = await mkdtempDisposable(join(tmpdir(), "discord-turn-"));
  const instance = await localAgent(dir.path, join(import.meta.dir, "../.output"), {
    id: "dpl_offline",
    projectId: "prj_offline",
    sandbox: "durable-bash-v2",
    runtime: "eve-1.30.0",
  });
  const config = {
    current: instance.target.identity.id,
    legacy: instance.target.identity.id,
    targets: [instance.target],
  };
  const secret = crypto.randomUUID();
  const client = createRoutedAgentClient({ secret, store, config });
  await using bot = callbacks();
  const db = await startLibsqlFixture();
  const extra = new Set([executionKey(continuationKey)]);
  const started = new Date();
  try {
    const migration = join(import.meta.dir, "../../shared/migrations/0002_workspace_receipts.sql");
    await db.client.executeMultiple(await Bun.file(migration).text());
    await using agent = startAgent(instance, {
      secret,
      registry: JSON.stringify(config),
      redisUrl,
      fixture: {
        botUrl: bot.botUrl,
        botSecret: bot.botSecret,
        dbUrl: db.url,
        dbToken: db.authToken,
        preload: import.meta.resolve("./tests/offline-gateway.ts"),
      },
    });
    await agent.check();
    const scenario = { probe, extra, client, store, bot };
    const one = await turn(scenario, first, firstReply);
    const two = await turn(scenario, second, secondReply);
    assert.equal(one.sessionId, two.sessionId);
    assert.notEqual(one.eveTurnId, two.eveTurnId);
    assert.equal(bot.prompts.length, 2);
    for (const [index, prompt] of bot.prompts.entries()) {
      const system = prompt
        .filter(({ role }) => role === "system")
        .map(({ content }) => z.string().safeParse(content).data)
        .join("\n");
      for (const instructions of [identity, soul]) {
        assert.ok(
          instructions.trim() && system.includes(instructions.trim()),
          `Missing ${instructions.split("\n")[0]} in system instructions on turn ${index + 1}`,
        );
      }
      assert.ok(
        JSON.stringify(prompt.at(-1)?.content).includes(
          index === 0 ? first.content : second.content,
        ),
      );
    }
  } finally {
    await db.stop();
    for (const date of [started, new Date()]) {
      const budget = "budget:tokens:" + date.toISOString().slice(0, 10) + ":" + userId;
      extra.add(budget);
      extra.add(budget + ":events");
    }
    await probe.redis.del(...extra);
  }
});
if (Result.isError(result)) {
  console.error("Compiled Discord turn check failed", messageOf(result.error.cause));
  process.exitCode = 1;
} else console.info("Compiled Eve completed two Discord turns in one local session.");
