/** @fileoverview Replay onboarding against the production schema and Discord builders without contacting members or requesting real email. */

import { expect, mock, test, spyOn } from "bun:test";
import { EventEmitter } from "node:events";

import { DISCORD_IDS } from "@wack/discord/constants.ts";
import { stagingDenied } from "@wack/discord/staging.ts";
import { fixture } from "@wack/verification/redis.ts";
import { MockLanguageModelV4 } from "ai/test";
import { Client, DiscordAPIError, Events } from "discord.js";

import { Ledger } from "../coordination.ts";
import { Tasks } from "../lifecycle.ts";
import { welcomeMode } from "../settings.ts";
import { activity } from "../welcome/activity.ts";
import { emailModal, opening } from "../welcome/cards.ts";
import { chat, requestEmail } from "../welcome/chat.ts";
import * as discovery from "../welcome/discovery.ts";
import { recentPosts, select } from "../welcome/discovery.ts";
import { attachWelcome, screen } from "../welcome/index.ts";
import { accepts, answer, type Delivery } from "../welcome/journey.ts";
import { day, week } from "../welcome/store.ts";
import { bot, pilot } from "./fixture.ts";
import { config } from "./interaction.ts";
import { joined, member, welcomeFixture } from "./welcome-fixture.ts";

const now = joined + 200;
const ship = {
  id: "1587190133088591983",
  author: "maker",
  username: "maker",
  at: joined,
  url: "https://discord.com/channels/1/2/3",
  text: "i soldered a custom pcb for my robot!!",
  replies: 0,
};
const intro = {
  id: "intro",
  author: member.id,
  at: now,
  room: DISCORD_IDS.channels.INTRODUCTIONS,
  url: "https://discord.com/channels/1/4/5",
};
const read = async () => [ship];

test("screening enrols only first-time human joins on the full-guild bot", async () => {
  using box = await welcomeFixture();
  const send = mock(async () => {});
  expect(welcomeMode(config)).toBe("off");
  expect(welcomeMode({ ...config, WELCOME_ENABLED: "true" })).toBe("direct");
  expect(welcomeMode({ ...config, DISCORD_CHANNEL_IDS: ["*"], WELCOME_ENABLED: "true" })).toBe(
    "guild",
  );
  await screen(box.journey, member, false, now, send);
  for (const invalid of [
    { guild: { id: "foreign" } },
    { user: { bot: true } },
    { flags: { has: () => true } },
    { joinedTimestamp: now - week },
  ])
    await screen(box.journey, { ...member, ...invalid }, true, now, send);
  expect(await box.store.find(member.id)).toBeUndefined();
  await screen(box.journey, { ...member, pending: true }, true, now, send);
  expect(send).not.toHaveBeenCalled();
  await Promise.all([true, false, false].map((add) => screen(box.journey, member, add, now, send)));
  expect(send).toHaveBeenCalledTimes(1);
  const first = opening(await box.current());
  expect(first.content).toContain("we’re a community of purdue students");
  expect(first.content).toContain("what brings you here?");
  expect(first.content).not.toContain("**");
  expect(
    first.components.flatMap((row) =>
      row.components.map((item) => ("label" in item.data ? item.data.label : "")),
    ),
  ).toEqual(["Just Looking Around", "Meet People", "Hack Night", "Work on a Project"]);
});

test("a replay retries failed greetings inside the nonce window but leaves blocked DMs alone", async () => {
  for (const code of [50_007, 50_013]) {
    using box = await welcomeFixture();

    const error = new DiscordAPIError(
      { code, message: "blocked" },
      code,
      403,
      "POST",
      "https://discord.com/api",
      {},
    );
    const attempt = mock(async () => {}).mockRejectedValue(error);
    await screen(box.journey, member, true, now, attempt);
    expect((await box.current()).phase).toBe(code === 50_007 ? "blocked" : "failed");
    const replay = mock(async () => {});
    await screen(box.journey, member, true, now + 1, replay);
    expect(replay).toHaveBeenCalledTimes(Number(code !== 50_007));
  }
});

test("DM choices lead to a project before email, and an open form survives an introduction", async () => {
  using box = await welcomeFixture();
  const { store, current } = box;
  const state = await box.enter();
  const journey = { ...box.journey, read };
  const outbox: Delivery[] = [];
  const send = async (message: Delivery) => {
    outbox.push(message);
  };
  const key = (action: string, revision: number) => `welcome:${state.id}:${revision}:${action}`;
  const turn = async (event: string, input: { key: string; values?: string[]; email?: string }) =>
    answer(journey, { state: await current(), input, send, event, now }, async (address) =>
      requestEmail(address, async (url, options) => {
        expect(url).toEndWith("/api/weekly");
        expect(options.body).toBe(JSON.stringify({ action: "request", email: "me@example.com" }));
        return Response.json({ ok: true });
      }),
    );
  await turn("1", { key: key("people", 0) });
  expect(outbox[0]?.content).toContain("talk to someone");
  await turn("2", { key: key("topics", 1), values: ["hardware"] });
  expect(outbox[1]).toMatchObject({
    forward: { message: ship.id, channel: DISCORD_IDS.channels.SHIP },
  });
  expect(outbox[2]?.content).toContain(ship.url);
  expect(outbox[2]?.content).toContain("@maker");
  expect(outbox[2]?.content).not.toContain("email");
  const offer = key("email", 2);
  expect(emailModal(offer).toJSON().custom_id).toBe(offer);
  expect(accepts(await current(), offer.replace(state.id, "other"))).toBe(false);
  expect(accepts(await current(), key("people", 0))).toBe(false);
  await activity(store, intro, read, async () => {});
  expect((await current()).suggested).toBe(ship.id);
  await turn("3", { key: offer, email: "me@example.com" });
  expect(outbox[3]?.content).toContain("check your inbox");
  expect((await current()).email_requested).toBe(now);
  expect(accepts(await current(), offer)).toBe(false);
  expect(JSON.stringify(await store.recent(state.id))).not.toContain("me@example.com");
  expect(await store.due(now + day)).toHaveLength(0);
});

test("one click forwards the original post, another advances and a rejected forward still links to the maker", async () => {
  using box = await welcomeFixture();
  const state = await box.enter();
  const second = { ...ship, id: "1587190133088591984", text: "", media: true, url: ship.url + "4" };
  const unavailable = mock(async () => {}).mockRejectedValue(new Error("unavailable"));
  const interpret = mock(async () => ({ profile: state, reply: "" }));
  const outbox: Delivery[] = [];
  const run = async (action: string) =>
    answer(
      { ...box.journey, read: async () => [ship, second] },
      {
        state: await box.current(),
        event: action,
        input: { key: `welcome:${state.id}:${action}` },
        now,
        async send(message) {
          outbox.push(message);
          if ("forward" in message && message.forward.message === second.id) return unavailable();
        },
      },
      undefined,
      interpret,
    );
  await run("0:browse");
  expect(outbox[0]).toMatchObject({ forward: { message: ship.id } });
  const next = "1:more:" + ship.id;
  expect(JSON.stringify(outbox[1])).toContain(next);
  await run(next);
  expect(outbox[2]).toMatchObject({ forward: { message: second.id } });
  expect(outbox[3]?.content).toContain(second.url);
  expect(interpret).not.toHaveBeenCalled();
  expect(accepts(await box.current(), `welcome:${state.id}:${next}`)).toBe(false);
});

test("free text can skip the quiz, but cannot request email or write an intro", async () => {
  using box = await welcomeFixture();
  const state = await box.enter();
  const model = new MockLanguageModelV4({
    doGenerate: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            goal: "build",
            topics: ["hardware"],
            reply: "what kind of robot?",
          }),
        },
      ],
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 1, text: 1, reasoning: undefined },
      },
      warnings: [],
    },
  });
  const outbox: string[] = [];
  const send = async (item: Delivery) => {
    if (item.content) outbox.push(item.content);
  };
  const email = mock(async () => true);
  await answer(
    { ...box.journey, read },
    { state, event: "a", input: { text: "my robot project!! sign up hi@example.org" }, now, send },
    email,
    (db, s, text, at) => chat(db, s, text, at, model),
  );
  expect(outbox[0]).toContain(ship.url);
  expect(email).not.toHaveBeenCalled();
  expect(JSON.stringify(await box.store.recent(state.id))).not.toContain("hi@example.org");
  await answer(box.journey, {
    state: await box.current(),
    event: "b",
    input: { key: `welcome:${state.id}:1:skip` },
    now,
    send,
  });
  expect(outbox[1]).toContain("your name");
  expect(outbox[1]).toContain("#introductions");
  expect((await box.current()).intro).toBeNull();
  const due = await box.store.due(now + day);
  expect(due).toHaveLength(1);
  await box.store.stop(member.id);
  expect(await box.store.remind(state.id, now + day)).toBeUndefined();
  expect(await box.store.recent(state.id)).toHaveLength(0);
  expect((await box.current()).goal).toBe("build");
});

test("model and email budgets survive retries, and transcripts expire independently of milestones", async () => {
  using box = await welcomeFixture();
  const state = await box.enter();
  const { store } = box;
  await store.advance(state, { goal: "people", topics: ["music"] }, "music", now);
  expect(await store.allowEmail(state.id, 1, now)).toBe(true);
  expect(await store.allowEmail(state.id, 1, now + 5)).toBe(false);
  for (const attempt of [1, 2, 3])
    expect(await store.allowEmail(state.id, 1, now + attempt * 60_000)).toBe(attempt < 3);
  for (let i = 0; i < 31; i++) expect(await store.allowChat(state.id, now)).toBe(i < 30);
  await store.prune(now + 15 * day);
  expect(await store.find(member.id)).toBeUndefined();
  expect(await store.recent(state.id)).toHaveLength(1);
  await store.prune(now + 91 * day);
  expect(await store.recent(state.id)).toHaveLength(0);
});

test("parallel recommendations share a page and exclude old and self-authored posts", async () => {
  const source = mock(read);
  const load = recentPosts(source);
  await Promise.all([load("ship", now), load("ship", now)]);

  expect(source).toHaveBeenCalledTimes(1);
  await load("ship", now + 300_000);
  expect(source).toHaveBeenCalledTimes(2);
  expect(
    select(
      [
        { ...ship, author: member.id },
        { ...ship, at: now - 31 * day },
      ],
      { member: member.id, topics: ["hardware"] },
      now,
    ),
  ).toBeUndefined();
});

test.skipIf(!process.env.REDIS_TEST_URL)(
  "Devver denies welcome DMs and private buttons outside the list",
  async () => {
    await using box = fixture();
    using sql = await welcomeFixture();
    const ledger = new Ledger(box.redis, box.namespace);
    expect(await ledger.acquire()).toBe(true);
    const client = new Client<true>({ intents: [] });
    const bus = new EventEmitter();
    Object.assign(client, { user: { id: bot }, on: bus.on.bind(bus) });
    const tasks = new Tasks();
    const send = mock(async () => {});
    const reply = mock(async () => {});
    attachWelcome(client, ledger, tasks, sql.store, {
      ...config,
      WELCOME_ENABLED: "true",
      VERCEL_TARGET_ENV: "staging",
    });
    const user = { id: member.id, send, bot: false };
    const dm = { id: crypto.randomUUID(), author: user, content: "hi" };
    bus.emit(Events.MessageCreate, dm);
    bus.emit(Events.MessageCreate, dm);
    bus.emit(Events.InteractionCreate, {
      applicationId: bot,
      user,
      isButton: () => true,
      customId: "welcome:old:email",
      reply,
    });
    await waitFor(() => send.mock.calls.length === 1 && reply.mock.calls.length === 1);
    expect(await tasks.drain()).toBe(true);
    expect(send).toHaveBeenCalledWith({ content: stagingDenied, nonce: dm.id, enforceNonce: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith(stagingDenied);
    await ledger.release();
    await client.destroy();
  },
);

test.skipIf(!process.env.REDIS_TEST_URL)(
  "the live listener path deduplicates joins, handles a private button, then clears DMs on stop",
  async () => {
    await using box = fixture();
    using sql = await welcomeFixture();
    const ledger = new Ledger(box.redis, box.namespace);
    expect(await ledger.acquire()).toBe(true);
    const client = new Client<true>({ intents: [] });
    const bus = new EventEmitter();
    Object.assign(client, { user: { id: bot }, on: bus.on.bind(bus) });
    const tasks = new Tasks();
    const outbox: Delivery[] = [];
    const send = async (message: Delivery) => {
      outbox.push(message);
    };
    const enabled = { ...config, WELCOME_ENABLED: "true" } as const;
    const binding = attachWelcome(client, ledger, tasks, sql.store, {
      ...enabled,
      DISCORD_CHANNEL_IDS: ["*"],
    });
    expect(binding.schedules.map((s) => s.name)).toContain("welcome-reminder");
    const entry = { ...member, joinedTimestamp: Date.now(), send };
    bus.emit(Events.GuildMemberAdd, entry);
    bus.emit(Events.GuildMemberAdd, entry);
    await waitFor(() => outbox.length === 1);
    const state = await sql.current();
    bus.removeAllListeners();
    const direct = attachWelcome(client, ledger, tasks, sql.store, enabled);
    expect(bus.listenerCount(Events.GuildMemberAdd)).toBe(0);
    expect(direct.event).toBeUndefined();
    expect(direct.schedules.map((s) => s.name)).toEqual(["welcome-retention"]);
    bus.emit(Events.MessageCreate, {
      id: crypto.randomUUID(),
      author: { id: "other", send },
      content: "hi",
    });
    const item = {
      id: crypto.randomUUID(),
      applicationId: bot,
      user: { id: pilot.owner, send },
      isButton: () => true,
      isStringSelectMenu: () => false,
      isModalSubmit: () => false,
      customId: `welcome:${state.id}:0:build`,
      deferUpdate: async () => {},
    };
    bus.emit(Events.InteractionCreate, item);
    bus.emit(Events.InteractionCreate, item);
    await waitFor(() => outbox.length === 2);
    expect(outbox[1]?.content).toContain("project");
    bus.emit(Events.MessageCreate, {
      id: "100000000000000027",
      author: { id: member.id, send },
      content: "stop",
    });
    await waitFor(() => outbox.length === 3);
    expect(await tasks.drain()).toBe(true);
    expect((await sql.current()).phase).toBe("stopped");
    expect(await sql.store.recent(state.id)).toHaveLength(0);
    await ledger.release();
  },
);

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBe(true);
}

test("count reciprocal replies and week-two posts separately", async () => {
  using calendar = spyOn(discovery, "nextNight").mockResolvedValue("calendar");
  for (const suggested of [false, true]) {
    using box = await welcomeFixture();
    await box.enter();
    const notify = mock(async () => {});
    const post = async (author: string, id: string, thread?: string, reply?: string) =>
      activity(box.store, { ...intro, author, id, thread, reply }, read, notify);
    await post(member.id, "intro");
    if (suggested) await post(member.id, "question", ship.id);
    else await post("peer", "hi", "intro");
    expect((await box.current()).conversation).toBeNull();
    if (suggested) await post("peer", "answer", ship.id, "question");
    else await post(member.id, "answer", "intro", "hi");
    expect((await box.current()).conversation).toBe(now);
    await activity(box.store, { ...intro, at: now + week }, read, notify);
    expect((await box.current()).week_two).toBe(now + week);
  }
  expect(calendar).toHaveBeenCalledTimes(2);
});

test("a stop during a model call suppresses the late reply and its transcript", async () => {
  using box = await welcomeFixture();
  const state = await box.enter();
  const deliver = mock(async () => {});
  await answer(
    box.journey,
    { state, event: "late", input: { text: "help me meet people" }, send: deliver, now },
    undefined,
    async () => {
      await box.store.stop(member.id);
      return { profile: state, reply: "late reply" };
    },
  );
  expect(deliver).not.toHaveBeenCalled();
  expect(await box.store.recent(state.id)).toHaveLength(0);
});
