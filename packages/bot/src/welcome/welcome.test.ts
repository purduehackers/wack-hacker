/** @fileoverview Exercise Discord joins and mixed button and chat turns without sending DMs. */
import { expect, test } from "bun:test";

import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { wireNull } from "@repo/shared/json";
import {
  milestone,
  welcomeRequest,
  type WelcomeRecord,
  type WelcomeChat,
} from "@repo/shared/welcome";
import { panic, Result } from "better-result";
import { DiscordAPIError, type MessageCreateOptions } from "discord.js";

import { introductionActivity, maybeCohort, participate, peerActivity } from "./activity.ts";
import { welcomeAgent } from "./agent.ts";
import { choose, initialChoices, nextStep, welcomeCard } from "./cards.ts";
import { emailModal, requestEmail } from "./email.ts";
import { nextHackNight, rankShips, rankIntroductions, evergreen } from "./recommendations.ts";
import { remind } from "./reminders.ts";
import {
  leaveServer,
  registerJoin,
  sendWelcome,
  readSession,
  saveSession,
  WEEK_MS,
  type WelcomeDeps,
} from "./sessions.ts";
import {
  advanceConversation,
  CHAT_LIMIT,
  welcomeTurn,
  type WelcomeTurn,
  type SocialUpdate,
} from "./turn.ts";

const user = "100000000000000000";
const channel = "200000000000000000";
const message = "300000000000000000";

function fixture() {
  const data = new Map<string, unknown>();
  const records: WelcomeRecord[] = [];
  const sent: MessageCreateOptions[] = [];
  const calls: WelcomeChat[] = [];
  const requests: string[] = [];
  const forgotten: string[] = [];
  const deps: WelcomeDeps = {
    async requestEmail(address) {
      requests.push(address);
      return true;
    },
    redis: {
      async get(key) {
        return data.get(key);
      },
      async set(key, value, options) {
        if (options?.nx && data.has(key)) return wireNull;
        data.set(key, value);
        return "OK";
      },
      async del(...keys) {
        return keys.filter((key) => data.delete(key)).length;
      },
      async sismember() {
        return 0;
      },
      async incrby(key, increment) {
        const next = Number(data.get(key) ?? 0) + increment;
        data.set(key, next);
        return next;
      },
      async expire() {
        return 1;
      },
    },
    agent: {
      async answer(chat) {
        calls.push(chat);
        return {
          reply: "Try a servo at Hack Night!! :)",
          choices: { goal: "build", interests: ["hardware"], stage: "idea" },
        };
      },
      async record(event) {
        expect(welcomeRequest.safeParse(event).success).toBe(true);
        records.push(event);
      },
      async forget(session) {
        forgotten.push(session);
      },
      async prune() {},
    },
  };
  const member = {
    guild: { id: DISCORD_GUILD_ID },
    id: user,
    user: { bot: false },
    pending: false,
    joinedTimestamp: Date.now(),
    flags: { has: () => false },
    async send(options: MessageCreateOptions) {
      sent.push(options);
      return { id: message, channelId: channel };
    },
  };
  const turn: WelcomeTurn = {
    user,
    channel,
    id: "interaction",
    input: { via: "button", key: "build", values: [], message },
    async recommend(profile, step) {
      if (step === "interests" && profile.goal === "night")
        return { text: nextHackNight([], new Date()) };
      if (step === "introduced")
        return {
          text: "meet another person!!",
          peer: {
            id: "400000000000000000",
            url: "https://discord.com/channels/1/2/400000000000000000",
          },
        };
      if (step === "connected") return { text: "the next hack night" };
      return step === "email" ? { text: "a recent project" } : {};
    },
    async deliver(card) {
      sent.push(card);
      return message;
    },
    async finish() {
      sent.push({ content: "finished" });
    },
  };
  return { deps, sent, records, member, turn, calls, requests, forgotten, data };
}

test("new members see the welcome once after screening even on replay", async () => {
  const { deps, sent, records, member } = fixture();
  await registerJoin(deps, { ...member, pending: true });
  expect(sent).toHaveLength(0);
  await Promise.all([sendWelcome(deps, member), registerJoin(deps, member)]);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.content).toBe(
    [
      "hey!! welcome to purdue hackers :)",
      "we’re a community of purdue students who build ambitious projects across hardware, robotics, design, software, music, and more.",
      "let me show you around!!",
      "what brings you here?",
      "-# ps: i'm a robot, you can also just chat with me!",
    ].join("\n\n"),
  );
  expect(records.flatMap((row) => row.milestones)).toEqual(["joined", "screened", "sent"]);
  expect(await readSession(deps.redis, user)).toMatchObject({
    channel,
    message,
    choices: initialChoices,
  });
});

test("ordinary role updates, other servers, bots, old joins and rejoins cannot start a DM", async () => {
  const { deps, sent, member } = fixture();
  await sendWelcome(deps, member);
  await registerJoin(deps, { ...member, guild: { id: "elsewhere" } });
  await registerJoin(deps, { ...member, user: { bot: true } });
  await registerJoin(deps, { ...member, flags: { has: () => true } });
  await registerJoin(deps, { ...member, joinedTimestamp: 1 });
  expect(sent).toHaveLength(0);
});

test("blocked DMs count once and leave no active conversation", async () => {
  const { deps, records, member } = fixture();
  const blocked = new DiscordAPIError(
    { message: "closed", code: 50_007 },
    50_007,
    403,
    "POST",
    "https://discord.com",
    {},
  );
  const delivery = Promise.withResolvers<never>();
  const result = registerJoin(deps, { ...member, send: () => delivery.promise });
  await Bun.sleep(1);
  delivery.reject(blocked);
  await result;
  await registerJoin(deps, member);
  expect(records.flatMap((row) => row.milestones)).toEqual(["joined", "screened", "blocked"]);
  await participate(deps, user, member.joinedTimestamp, false);
  expect(records.at(-1)?.milestones).toEqual(["posted"]);
  expect(await readSession(deps.redis, user)).toBeUndefined();
});

test("text can supply every remaining answer after a button, and stop ends the chat", async () => {
  const { deps, sent, member, turn, calls, records } = fixture();
  await registerJoin(deps, member);
  await welcomeTurn(deps, turn);
  await welcomeTurn(deps, turn);
  expect(sent).toHaveLength(2);
  const input = { via: "chat", text: "i have an idea for a robot" } as const;
  await welcomeTurn(deps, { ...turn, id: "dm1", input });
  expect(calls[0]?.choices.goal).toBe("build");
  expect(sent[2]?.content).toContain("try a servo at hack night!! :)");
  expect(sent[2]?.content).toContain("a recent project");
  expect(records.at(-1)?.turn).toMatchObject({
    via: "chat",
    input: input.text,
    choices: { interests: ["hardware"] },
  });
  expect(records.at(-1)?.milestones).toContain("recommended");
  await welcomeTurn(deps, { ...turn, id: "stop", input: { via: "chat", text: "stop" } });
  await welcomeTurn(deps, { ...turn, id: "dm2", input });
  expect(calls).toHaveLength(1);
  expect(await readSession(deps.redis, user)).toBeUndefined();
});

test("unrelated DMs and old cards do not enter the agent or transcript", async () => {
  const { deps, member, turn, calls, sent } = fixture();
  await registerJoin(deps, member);
  const input = { via: "chat", text: "hey" } as const;
  await welcomeTurn(deps, { ...turn, user: "other", input });
  await welcomeTurn(deps, { ...turn, channel: "other", input });
  await welcomeTurn(deps, {
    ...turn,
    input: { via: "button", key: "browse", values: [], message: "old" },
  });
  expect(calls).toHaveLength(0);
  expect(sent).toHaveLength(1);
  expect(await readSession(deps.redis, user)).toBeDefined();
});

test("all four routes have a single interest question and accept multiple interests", () => {
  for (const goal of ["browse", "night", "people", "build"])
    expect(nextStep(choose(initialChoices, goal, []))).toBe("interests");
  const build = choose(initialChoices, "build", []);
  expect(welcomeCard(build).components[0]?.toJSON().components[0]).toMatchObject({ max_values: 6 });
  const fields = choose(build, "interests", ["software", "hardware", "exploring"]);
  expect(fields.interests).toEqual(["software", "hardware"]);
  expect(nextStep(fields)).toBe("email");
  expect(choose(fields, "starting", [])).toBe(fields);
  expect(choose(fields, "night", [])).toBe(fields);
});

test("human replies and participation on another Indiana day count once", async () => {
  const { deps, member, records } = fixture();
  await registerJoin(deps, member);
  const at = member.joinedTimestamp;
  for (const reply of [false, false, true, true]) await participate(deps, user, at, reply);
  await participate(deps, user, at + 86_400_000, false);
  expect(records.flatMap((row) => row.milestones).slice(3)).toEqual([
    "posted",
    "received_reply",
    "returned",
  ]);
});

test("rank recent valid ships by interest overlap, remove URLs and exclude stale or deleted threads", () => {
  const now = Date.now();
  const item = {
    id: "base",
    author: { id: user, bot: false },
    createdTimestamp: now,
    hasThread: true,
    attachments: { size: 1 },
    content: "I built a robot that folds my clothes.",
  };
  const entries = rankShips(
    [
      item,
      { ...item, id: "old", createdTimestamp: 1 },
      { ...item, id: "deleted", hasThread: false },
      { ...item, id: "bot", author: { id: user, bot: true } },
      { ...item, id: "other", content: "I wrote a song for our studio." },
      {
        ...item,
        id: "double",
        createdTimestamp: now - 1000,
        content: "I built a game that uses a GPS tracker! https://example.com @everyone",
      },
    ],
    ["hardware", "games"],
    now,
  );
  expect(entries.map((entry) => entry.post.id)).toEqual(["double", "base"]);
  expect(entries[0]?.excerpt).toBe("i built a game that uses a gps tracker!");
});

test("Hack Night links use the next published event and never a draft", () => {
  const now = new Date("2026-12-31T18:00:00Z");
  const event = {
    name: "Hack Night 8.0",
    id: "8",
    eventType: "hack-night",
    slug: "8.0",
    published: true,
    location_name: "HIVE",
    start: "2027-01-16T01:00:00Z",
    end: "2027-01-16T08:00:00Z",
  };
  const draft = { ...event, published: false, slug: "draft" };
  expect(nextHackNight([draft], now)).toContain("our calendar");
  expect(nextHackNight([draft, event], now)).toContain("at hive!! [rsvp here]");
  expect(nextHackNight([draft, event], now)).toContain(
    "https://events.purduehackers.com/events/hack-night/8.0",
  );
});

test("leaving during screening cancels the pending DM", async () => {
  const { deps, member, sent } = fixture();
  await registerJoin(deps, { ...member, pending: true });
  await leaveServer(deps, member.id);
  await sendWelcome(deps, member);
  expect(sent).toHaveLength(0);
});

test("Just Looking Around leads to a real example even if the member picks Surprise Me", async () => {
  const { deps, member, turn, sent, calls } = fixture();
  await registerJoin(deps, member);
  await welcomeTurn(deps, {
    ...turn,
    input: { via: "button", key: "browse", message, values: [] },
  });
  expect(sent.at(-1)?.content).toContain("what catches your eye?");
  await welcomeTurn(deps, {
    ...turn,
    id: "surprise",
    input: { via: "select", key: "interests", message, values: ["exploring"] },
  });
  expect(sent.at(-1)?.content).toContain("a recent project");
  expect(calls).toHaveLength(0);
});

test("the welcome has only the four original choices with Discord emoji", () => {
  const opening = welcomeCard(initialChoices);
  const controls = opening.components.map((row) => row.toJSON().components).flat();
  expect(controls).toHaveLength(4);
  expect(controls).toMatchObject([
    { custom_id: "welcome:browse", label: "Just Looking Around", emoji: { name: "👀" } },
    { custom_id: "welcome:people", label: "Meet People", emoji: { name: "👋" } },
    { custom_id: "welcome:night", label: "Hack Night", emoji: { name: "🌙" } },
    { custom_id: "welcome:build", label: "Work on a Project", emoji: { name: "🛠️" } },
  ]);
});

test("plain lowercase questions have emoji controls with capitalized labels", () => {
  const build = choose(initialChoices, "build", []);
  const selected = choose(build, "interests", ["hardware"]);

  const screens = [
    welcomeCard(initialChoices),
    welcomeCard(initialChoices, { reply: "hey!!" }),
    welcomeCard(build),
    welcomeCard(selected),
    welcomeCard(selected, { email: "requested" }),
  ];
  for (const card of screens) {
    expect(card.content).toBe(card.content.toLowerCase());
    expect(card.content).not.toContain("**");
    for (const row of card.components) {
      for (const control of row.toJSON().components) {
        if ("custom_id" in control) expect(control.custom_id).not.toBe("welcome:stop");
        if ("label" in control) expect(control.label).toMatch(/^[A-Z]/u);
        if ("emoji" in control) expect(control.emoji?.name).toBeTruthy();
      }
    }
  }
});

async function reachEmail(goal = "night") {
  const flow = fixture();
  await registerJoin(flow.deps, flow.member);
  await welcomeTurn(flow.deps, {
    ...flow.turn,
    input: { via: "button", key: goal, message, values: [] },
  });
  await welcomeTurn(flow.deps, {
    ...flow.turn,
    id: "pick",
    input: { via: "select", key: "interests", message, values: ["design"] },
  });
  return flow;
}

test("each goal personalizes, delivers a project, offers email and continues to an intro on skip", async () => {
  for (const goal of ["build", "night", "people", "browse"]) {
    const { deps, turn, records, sent, requests } = await reachEmail(goal);
    if (goal === "night") expect(sent[1]?.content).toContain("our calendar");
    expect(sent[2]?.content).toContain("a recent project");
    expect(sent[2]?.content).not.toContain("#introductions");
    expect(records.at(-1)?.milestones).toEqual([
      "answered",
      "personalized",
      "recommended",
      "email_offered",
    ]);
    expect(JSON.stringify(sent[2]?.components)).not.toContain("again");
    expect(JSON.stringify(sent[2]?.components)).toContain("welcome:skip");
    await welcomeTurn(deps, {
      ...turn,
      id: "decline",
      input: { via: "button", key: "skip", message, values: [] },
    });
    expect(sent.at(-1)?.content).toContain("#introductions");
    expect(sent.at(-1)?.content).toContain("your name");
    expect(records.at(-1)?.milestones).toEqual(["answered", "intro_invited", "email_skipped"]);
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(sent.at(-1)?.components)).not.toContain("Get Event Emails");
    expect((await readSession(deps.redis, user))?.email).toBe("skipped");
    await welcomeTurn(deps, {
      ...turn,
      id: "stale",
      input: { via: "form", message, email: "maya@example.com" },
    });
    expect(requests).toHaveLength(0);
  }
  expect(emailModal().toJSON().components).toHaveLength(1);
});
test("the email form requests a settings link once, then links straight to introductions", async () => {
  const { deps, requests, calls, turn, sent, records } = await reachEmail();
  const address = "maya@example.com";
  const input = { via: "form", message, email: address } as const;
  await welcomeTurn(deps, { ...turn, id: "email", input });
  await welcomeTurn(deps, { ...turn, id: "email", input });
  await welcomeTurn(deps, { ...turn, id: "repeat", input });
  expect(requests).toEqual([address]);
  expect(sent.at(-1)?.content).toContain("check your inbox");
  expect(records.at(-1)?.milestones).toContain("email_requested");
  expect(JSON.stringify(records)).not.toContain(address);
  expect(sent.at(-1)?.content).toContain("#introductions");
  const state = await readSession(deps.redis, user);
  expect(state?.email).toBe("requested");
  const view = welcomeCard(choose(choose(initialChoices, "night", []), "interests", ["games"]), {
    email: "requested",
  });
  expect(view.components[0]?.toJSON().components).toMatchObject([
    {
      label: "Introduce Yourself",
      url: "https://discord.com/channels/772576325897945119/1182158612454449282",
    },
  ]);
  expect(calls).toHaveLength(0);
});

test("the introduction link opens Discord without collecting personal details in a form", () => {
  const people = choose(initialChoices, "people", []);
  const profile = choose(people, "interests", ["software", "hardware"]);
  const view = welcomeCard(profile, { email: "skipped" });
  expect(view.content).toContain("your name");
  expect(view.content).toContain("software + hardware");
  expect(view.content).not.toMatch(/draft|write.*intro/iu);
  const link = view.components[0]?.toJSON().components[0];
  expect(link).not.toHaveProperty("custom_id");
  expect(link).toHaveProperty(
    "url",
    "https://discord.com/channels/772576325897945119/1182158612454449282",
  );
  expect(choose(profile, "intro", [])).toBe(profile);
});

test("stale, invalid or declined email requests do not count as notification setup", async () => {
  const { deps, requests, turn, sent, records } = await reachEmail();
  const input = { via: "form", message, email: "bad" } as const;
  await welcomeTurn(deps, { ...turn, id: "bad", input });
  expect(sent.at(-1)?.content).toContain("check the address");
  const email = "maya@example.com";
  await welcomeTurn(deps, { ...turn, id: "old", input: { ...input, message: "old", email } });
  expect(requests).toHaveLength(0);
  deps.requestEmail = async () => false;
  await welcomeTurn(deps, { ...turn, id: "failed", input: { ...input, email } });
  expect(records.at(-1)?.milestones).toContain("email_failed");
  expect(sent.at(-1)?.content).toContain("notification settings");
  expect((await readSession(deps.redis, user))?.email).toBeUndefined();
});

test("event email setup uses the site's request action and requires a successful response", async () => {
  const email = "maya@example.com";
  const accepted = await requestEmail(email, async (url, options) => {
    expect(url).toBe("https://events.purduehackers.com/api/weekly");
    expect(options.method).toBe("POST");
    expect(options.body).toBe(JSON.stringify({ action: "request", email }));
    return Response.json({ ok: true });
  });
  expect(accepted).toBe(true);
  expect(await requestEmail(email, async () => new Response("", { status: 429 }))).toBe(false);
  expect(await requestEmail(email, async () => Response.json({ ok: false }))).toBe(false);
});

test("an intro, another person's thread reply and the member answering back count separately", async () => {
  const { deps, member, records } = fixture();
  await registerJoin(deps, member);
  const root = { user, id: "root", at: member.joinedTimestamp };
  await introductionActivity(deps, root);
  await introductionActivity(deps, { ...root, thread: root.id, id: "extra" });
  expect(records.at(-1)?.milestones).toEqual(["introduced"]);
  const response = { ...root, thread: root.id, user: "peer", id: "response" };
  await introductionActivity(deps, response);
  await introductionActivity(deps, response);
  await introductionActivity(deps, { ...root, thread: root.id, id: "return" });
  expect(records.flatMap((row) => row.milestones).slice(3)).toEqual([
    "introduced",
    "intro_reply",
    "received_reply",
    "intro_conversation",
  ]);
});

test("inline intro replies follow their original post and stop on departure", async () => {
  const { deps, member, records } = fixture();
  await registerJoin(deps, member);
  const root = { user, id: "root", at: member.joinedTimestamp };
  await introductionActivity(deps, root);
  await introductionActivity(deps, { ...root, replyTo: root.id, id: "response", user: "peer" });
  await introductionActivity(deps, { ...root, replyTo: "response", id: "return" });
  expect(records.at(-1)?.milestones).toEqual(["intro_conversation"]);
  await leaveServer(deps, user);
  await introductionActivity(deps, { ...root, thread: root.id, id: "late", user: "peer" });
  expect(records.at(-1)?.milestones).toEqual(["stopped"]);
});

test("an email error still allows a typed decline to continue into introductions", async () => {
  const { deps, turn, calls, sent, records } = await reachEmail("people");
  await welcomeTurn(deps, {
    ...turn,
    id: "invalid",
    input: { via: "form", message, email: "invalid" },
  });
  expect(JSON.stringify(sent.at(-1)?.components)).toContain("welcome:skip");
  await welcomeTurn(deps, { ...turn, id: "pass", input: { via: "chat", text: "no thanks!" } });
  expect(calls).toHaveLength(0);
  expect(sent.at(-1)?.content).toContain("art & design");
  expect(records.at(-1)?.milestones).toContain("email_skipped");
});

test("a peer match sends one follow-up and a human conversation advances that same DM", async () => {
  const { deps, turn, member, records } = await reachEmail("people");
  await welcomeTurn(deps, { ...turn, id: "pass", input: { via: "chat", text: "not now" } });
  const changed: string[] = [];
  const apply = async (event: SocialUpdate) =>
    advanceConversation(deps, event, turn.recommend, async (session, card, mode) => {
      expect(mode).toBe(changed.length ? "edit" : "followUp");
      expect(session.message).toBe(changed.length ? "800000000000000000" : message);
      changed.push(JSON.stringify(card));
      return Result.ok("800000000000000000");
    });
  const updates: SocialUpdate[] = [];
  const root = { user, id: "500000000000000000", at: member.joinedTimestamp };
  await introductionActivity(deps, root, (event) => updates.push(event));
  const reply = { user: "peer", thread: root.id, id: "600000000000000000", at: root.at + 100 };
  await introductionActivity(deps, reply, (event) => updates.push(event));
  await introductionActivity(
    deps,
    { ...root, id: "700000000000000000", at: root.at + 200, thread: root.id },
    (event) => updates.push(event),
  );
  for (const event of [...updates, ...updates]) await apply(event);
  expect(changed).toHaveLength(3);
  expect(changed[0]).toContain("https://discord.com/channels/1/2/400000000000000000");
  expect(changed[1]).toContain("/500000000000000000/600000000000000000");
  expect(changed[2]).toContain("the next hack night");
  expect(changed.join()).not.toContain("Get Event Emails");
  expect(records.filter((row) => row.milestones.includes("peer_suggested"))).toHaveLength(1);
});

test("without a matching introduction the bot edits quietly and records no peer match", async () => {
  const { deps, turn, member, records } = await reachEmail();
  await welcomeTurn(deps, { ...turn, id: "pass", input: { via: "chat", text: "skip" } });
  const updates: SocialUpdate[] = [];
  await introductionActivity(deps, { user, id: message, at: member.joinedTimestamp }, (event) =>
    updates.push(event),
  );
  expect(updates).toHaveLength(1);
  for (const event of updates)
    await advanceConversation(
      deps,
      event,
      async () => ({}),
      async (state, card, mode) => {
        expect(mode).toBe("edit");
        expect(card.content).toContain("someone else who just joined");
        return Result.ok(state.message);
      },
    );
  expect(records.flatMap((row) => row.milestones)).not.toContain("peer_suggested");
});

test("an intro during email setup gets a match immediately and the open form still works once", async () => {
  const { deps, turn, member, sent, records } = await reachEmail("people");
  const updates: SocialUpdate[] = [];
  await introductionActivity(deps, { user, id: message, at: member.joinedTimestamp }, (event) =>
    updates.push(event),
  );
  for (const event of updates)
    await advanceConversation(deps, event, turn.recommend, async (_, card, mode) => {
      expect(mode).toBe("followUp");
      expect(card.content).toContain("meet another person");
      return Result.ok("700000000000000000");
    });
  expect(records.at(-1)?.milestones).toContain("peer_suggested");
  const input = { via: "form", message, email: "maya@example.com" } as const;
  await welcomeTurn(deps, { ...turn, id: "submit", input });
  await welcomeTurn(deps, { ...turn, id: "replay", input });
  expect(records.filter((row) => row.milestones.includes("email_requested"))).toHaveLength(1);
  expect(sent.at(-1)?.content).toContain("check your inbox");
  expect(sent.at(-1)?.content).toContain("meet another person");
  expect(records.at(-1)?.milestones).toContain("peer_suggested");
  expect(records.at(-1)?.milestones).not.toContain("intro_invited");
  const visit = { user, id: "visit", at: member.joinedTimestamp };
  await introductionActivity(deps, { ...visit, thread: "some-other-thread" });
  expect(records.flatMap((row) => row.milestones)).not.toContain("peer_contacted");
  await introductionActivity(deps, { ...visit, thread: "400000000000000000" });
  await introductionActivity(deps, { ...visit, replyTo: "400000000000000000" });
  expect(records.filter((row) => row.milestones.includes("peer_contacted"))).toHaveLength(1);
});

test("art and design highlights favor inviting projects and introductions without a thread", () => {
  const now = Date.now();
  const first = {
    content: "i have been drawing portraits for fifty days. join me!!",
    createdTimestamp: now - 1000,
    hasThread: true,
    author: { id: "maker", bot: false },
    id: "inviting",
    attachments: { size: 1 },
  };
  const latest = {
    ...first,
    createdTimestamp: now,
    content: "i made this sketch over the weekend",
    id: "latest",
  };
  expect(rankShips([latest, first], ["design"], now)[0]?.post.id).toBe("inviting");
  const quiet = { ...first, hasThread: false };
  expect(
    rankIntroductions(
      [
        latest,
        quiet,
        { ...quiet, createdTimestamp: 1 },
        { ...quiet, content: "i am interested in music and audio" },
      ],
      ["design"],
      now,
    ),
  ).toEqual([quiet, latest]);
  expect(evergreen({ ...initialChoices, interests: ["design"] })).toContain("the-best-badge");
});

test("a stopped session never updates its DM in response to public activity", async () => {
  const { deps, turn, member } = await reachEmail();
  const updates: SocialUpdate[] = [];
  await introductionActivity(deps, { user, id: message, at: member.joinedTimestamp }, (event) =>
    updates.push(event),
  );
  await welcomeTurn(deps, { ...turn, id: "stop", input: { via: "chat", text: "stop" } });
  let edits = 0;
  for (const event of updates)
    await advanceConversation(deps, event, turn.recommend, async () => {
      edits++;
      return Result.ok(message);
    });
  expect(edits).toBe(0);
  expect(await readSession(deps.redis, user)).toBeUndefined();
});

test("a member's own second-week post is distinct from returning on another day in week one", async () => {
  const { deps, member, records } = fixture();
  await registerJoin(deps, member);
  const start = member.joinedTimestamp;
  await participate(deps, user, start, false);
  await participate(deps, user, start + WEEK_MS, true);
  await participate(deps, user, start + 2 * WEEK_MS, false);
  expect(records.at(-1)?.milestones).toEqual(["posted"]);
  await participate(deps, user, start + WEEK_MS, false);
  await participate(deps, user, start + WEEK_MS + 10, false);
  expect(records.flatMap((row) => row.milestones).slice(3)).toEqual(["posted", "week_two_post"]);
});

test("a direct answer to the member in a recommended project counts once, ambient discussion does not", async () => {
  const { deps, member, records } = await reachEmail();
  const state = await readSession(deps.redis, user);
  if (!state) return panic("missing welcome");
  const thread = "555555555555555555";
  await saveSession(deps.redis, user, { ...state, suggestedPost: thread });
  const contact = { user, id: "contact", thread, at: member.joinedTimestamp };
  await peerActivity(deps, contact);
  const other = { ...contact, user: "someone", id: "other" };
  await peerActivity(deps, other);
  await peerActivity(deps, { ...contact, id: "self", replyTo: contact.id });
  expect(records.at(-1)?.milestones).toEqual(["peer_contacted"]);
  await peerActivity(deps, { ...other, replyTo: contact.id });
  await peerActivity(deps, { ...other, replyTo: contact.id });
  expect(records.flatMap((row) => row.milestones).slice(-2)).toEqual([
    "peer_contacted",
    "peer_replied",
  ]);
});

test("the reminder is idempotent and a later intro moves directly to a person, even after closing the email form", async () => {
  const { deps, turn, records, member } = await reachEmail("people");
  const state = await readSession(deps.redis, user);
  if (!state) return panic("missing welcome");
  const entry = { user, session: state.session };
  const deliver: Parameters<typeof remind>[2] = async (current, card, mode) => {
    expect(current.message).toBe(message);
    expect(mode).toBe("reminder");
    expect(card.content).toContain("swap sketches");
    expect(card.components).toHaveLength(1);
    return Result.ok("700000000000000000");
  };
  await Promise.all([remind(deps, entry, deliver), remind(deps, entry, deliver)]);
  expect(records.filter((r) => r.milestones.includes("intro_reminded"))).toHaveLength(1);
  const updates: SocialUpdate[] = [];
  await introductionActivity(deps, { user, id: message, at: member.joinedTimestamp }, (e) =>
    updates.push(e),
  );
  for (const event of updates)
    await advanceConversation(deps, event, turn.recommend, async () => Result.ok(message));
  expect(records.at(-1)?.milestones).toContain("peer_suggested");
  expect(records.flatMap((row) => row.milestones)).not.toContain("email_skipped");
});

test("the reminder skips members who posted, stopped, left, or never answered", async () => {
  for (const action of ["post", "stop", "leave", "ignored"]) {
    const { deps, turn, member } = await reachEmail();
    const state = await readSession(deps.redis, user);
    if (!state) return panic("missing welcome");
    if (action === "post") await participate(deps, user, member.joinedTimestamp, false);
    if (action === "stop")
      await welcomeTurn(deps, { ...turn, id: "stop", input: { via: "chat", text: "stop" } });
    if (action === "leave") await leaveServer(deps, user);
    if (action === "ignored")
      await saveSession(deps.redis, user, { ...state, choices: initialChoices });
    await remind(deps, { user, session: state.session }, async () => {
      return panic("unexpected reminder");
    });
  }
});

test("stopping deletes the transcript but keeps the anonymous milestones", async () => {
  const { deps, member, turn, records, forgotten } = fixture();
  await registerJoin(deps, member);
  const session = (await readSession(deps.redis, user))?.session;
  await welcomeTurn(deps, { ...turn, id: "stop", input: { via: "chat", text: "stop" } });
  expect(forgotten).toHaveLength(1);
  expect(forgotten[0]).toBe(session);
  expect(records.at(-1)?.milestones).toEqual(["stopped"]);
});

test("one session can trigger at most three setup emails", async () => {
  const { deps, turn, requests, data, sent } = await reachEmail();
  deps.requestEmail = async (address) => {
    requests.push(address);
    return false;
  };
  const session = (await readSession(deps.redis, user))?.session;
  for (let attempt = 0; attempt < 5; attempt++) {
    data.delete(`welcome:email:${session}`);
    await welcomeTurn(deps, {
      ...turn,
      id: `email${attempt}`,
      input: { via: "form", message, email: `person${attempt}@example.com` },
    });
  }
  expect(requests).toHaveLength(3);
  expect(sent.at(-1)?.content).toContain("a few tries already");
});

test("chat stops calling the model after the per-session limit", async () => {
  const { deps, member, turn, calls, sent, data } = fixture();
  await registerJoin(deps, member);
  const session = (await readSession(deps.redis, user))?.session;
  data.set(`welcome:chats:${session}`, CHAT_LIMIT);
  await welcomeTurn(deps, { ...turn, id: "dm", input: { via: "chat", text: "hi" } });
  expect(calls).toHaveLength(0);
  expect(sent.at(-1)?.content).toContain("use the buttons below");
});

test("a failed turn tells the member to retry and releases the event", async () => {
  const { deps, member, turn, data } = fixture();
  await registerJoin(deps, member);
  let failed = 0;
  const broken: WelcomeTurn = {
    ...turn,
    deliver: async () => panic("discord unavailable"),
    fail: async () => {
      failed++;
    },
  };
  await expect(welcomeTurn(deps, broken)).rejects.toBeDefined();
  expect(failed).toBe(1);
  expect(data.has(`welcome:event:${turn.id}`)).toBe(false);
});

test("an unexpected DM failure can retry, a blocked DM cannot", async () => {
  const { deps, member, sent, records } = fixture();
  await registerJoin(deps, { ...member, send: async () => panic("network") });
  expect(records.at(-1)?.milestones).toEqual(["screened", "failed"]);
  await sendWelcome(deps, member);
  expect(sent).toHaveLength(1);
});

test("analytics writes retry only on transient failures", async () => {
  const reporter = { emit: () => undefined, captureDefect: () => undefined };
  const record: WelcomeRecord = {
    kind: "record",
    session: crypto.randomUUID(),
    milestones: ["joined"],
  };
  for (const [status, expected] of [
    [400, 1],
    [503, 3],
    [200, 1],
  ] as const) {
    let attempts = 0;
    const agent = welcomeAgent("http://agent.test", "secret", reporter, {
      backoff: [0, 0],
      send: async () => {
        attempts++;
        return new Response(undefined, { status });
      },
    });
    await agent.record(record);
    expect(attempts).toBe(expected);
  }
});

test("a record can carry every milestone", () => {
  const all: WelcomeRecord = {
    kind: "record",
    session: crypto.randomUUID(),
    milestones: [...milestone.options],
  };
  expect(welcomeRequest.safeParse(all).success).toBe(true);
});

test("only members who joined in the last two weeks need a Redis lookup", () => {
  const now = Date.now();
  expect(maybeCohort(now - WEEK_MS, now)).toBe(true);
  expect(maybeCohort(now - WEEK_MS * 3, now)).toBe(false);
  expect(maybeCohort(undefined, now)).toBe(true);
});
