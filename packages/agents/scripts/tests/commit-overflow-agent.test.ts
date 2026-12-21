/* oxlint-disable unicorn/no-null -- Discord sends a null id for standard emoji. */
import { describe, expect, test } from "bun:test";

import { avatarUrl, projectEmbed } from "@repo/shared/commit-overflow/card";
import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { renderEmbedsSchema } from "@repo/shared/wire";
import { MessageType } from "discord-api-types/v10";

import { deliveryEmbeds, queueEmbed } from "../../agent/lib/discord/embeds.ts";
import {
  ANNOUNCEMENT_THREAD,
  FORUM,
  isOwnerPost,
  markerEmojis,
  parseMessageRef,
  postSummary,
  reactionState,
  seasonThread,
  type Message,
  type Thread,
} from "../../agent/subagents/commit-overflow/lib/discord.ts";
import { seasonNote } from "../../agent/subagents/commit-overflow/lib/saving.ts";

const THREAD = "1300000000000000001";
const OWNER = "1300000000000000002";
const POST = "1300000000000000003";

const thread: Thread = {
  id: THREAD,
  type: 11,
  guild_id: DISCORD_GUILD_ID,
  parent_id: FORUM,
  owner_id: OWNER,
};

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: POST,
    channel_id: THREAD,
    type: MessageType.Default,
    content: "shipped the parser",
    timestamp: "2026-12-22T15:00:00.000Z",
    author: { id: OWNER },
    attachments: [],
    message_snapshots: [],
    ...overrides,
  };
}

const days = Array.from({ length: 22 }, (_, i) =>
  new Date(Date.UTC(2026, 11, 21 + i)).toISOString().slice(0, 10),
);
const profile = {
  season: "2026",
  handle: "builder",
  displayName: "Builder 🎄",
  title: "A <very> long project title that will not fit on one line of the card",
  description: "Writing a compiler & a terminal emulator. ".repeat(6),
  page: "https://commit.purduehackers.com/@builder",
  start: days[0] ?? "",
  end: days.at(-1) ?? "",
  today: days[3] ?? "",
  activity: days.map((day, i) => ({ day, updates: [2, 0, 9, 1][i] ?? 0 })),
  stats: { total: 3, longest: 2, current: 1 },
  updates: 12,
  goal: 10,
  recent: [
    {
      message: POST,
      day: days[3] ?? "",
      posted: Date.UTC(2026, 11, 24, 15),
      content: "Shipped the *parser* [link](https://example.com)",
      link: `https://discord.com/channels/${DISCORD_GUILD_ID}/${THREAD}/${POST}`,
      attachments: 0,
      image: null,
    },
  ],
};

/** Enough of Redis's HSET/HVALS behind `eval` for the embed queue. */
function fakeRedis() {
  const hashes = new Map<string, Map<string, string>>();
  return {
    hashes,
    eval: async (script: string, keys: string[], args: (string | number)[]) => {
      const hash = hashes.get(keys[0] ?? "") ?? new Map<string, string>();
      hashes.set(keys[0] ?? "", hash);
      if (script.includes("HVALS")) return [...hash.values()].map((v) => JSON.parse(v));
      const [field, value, max] = args.map(String);
      if (!hash.has(field ?? "") && hash.size >= Number(max)) return 0;
      hash.set(field ?? "", value ?? "");
      return 1;
    },
  };
}

describe("Commit Overflow specialist", () => {
  test("reads message links only from the Purdue Hackers server, and bare IDs from the current thread", () => {
    const link = `https://discord.com/channels/${DISCORD_GUILD_ID}/${THREAD}/${POST}`;
    expect(parseMessageRef(link, undefined)).toEqual({ channel: THREAD, message: POST });
    expect(parseMessageRef(link.replace("discord.com", "canary.discord.com"), undefined)).toEqual({
      channel: THREAD,
      message: POST,
    });
    expect(parseMessageRef(link.replace(DISCORD_GUILD_ID, "1".repeat(18)), THREAD)).toBeUndefined();
    expect(parseMessageRef(POST, THREAD)).toEqual({ channel: THREAD, message: POST });
    expect(parseMessageRef(POST, undefined)).toBeUndefined();
    expect(parseMessageRef("not a link", THREAD)).toBeUndefined();
  });

  test("tells a member's marker, Wack Hacker's save and the bot's acceptance apart", () => {
    const green = { id: null, name: "🟩" };
    const custom = { id: "1054579874616066068", name: "green" };
    expect(reactionState(message())).toEqual({
      marked: false,
      savedByAgent: false,
      published: false,
    });
    const human = message({ reactions: [{ count: 1, me: false, emoji: green }] });
    expect(reactionState(human)).toEqual({ marked: true, savedByAgent: false, published: false });
    const saved = message({
      reactions: [
        { count: 1, me: true, emoji: green },
        { count: 1, me: true, emoji: { id: null, name: "✅" } },
      ],
    });
    expect(reactionState(saved)).toEqual({ marked: true, savedByAgent: true, published: true });
    const both = message({
      reactions: [
        { count: 1, me: false, emoji: green },
        { count: 1, me: false, emoji: custom },
      ],
    });
    expect(markerEmojis(both)).toEqual([
      encodeURIComponent("🟩"),
      encodeURIComponent("green:1054579874616066068"),
    ]);
  });

  test("only the owner's own plain posts in a season thread can be saved", () => {
    expect(seasonThread(thread)).toBe(true);
    expect(seasonThread({ ...thread, id: ANNOUNCEMENT_THREAD })).toBe(false);
    expect(seasonThread({ ...thread, parent_id: "1300000000000000009" })).toBe(false);
    expect(isOwnerPost(thread, message())).toBe(true);
    expect(isOwnerPost(thread, message({ id: THREAD }))).toBe(false);
    expect(isOwnerPost(thread, message({ author: { id: "1300000000000000004" } }))).toBe(false);
    expect(isOwnerPost(thread, message({ author: { id: OWNER, bot: true } }))).toBe(false);
    expect(isOwnerPost(thread, message({ type: MessageType.ThreadStarterMessage }))).toBe(false);
  });

  test("a forwarded update is summarized from its snapshot", () => {
    const summary = postSummary(
      thread,
      message({
        content: "",
        attachments: [],
        message_snapshots: [
          {
            message: {
              content: "first commit from the original channel",
              attachments: [{ id: "1300000000000000005" }],
            },
          },
        ],
      }),
    );
    expect(summary.excerpt).toBe("first commit from the original channel");
    expect(summary.attachments).toBe(1);
  });

  test("warns when the site will not count a post's day", () => {
    expect(seasonNote(message({ timestamp: "2026-12-21T04:59:00.000Z" }))).toBeUndefined();
    expect(seasonNote(message({ timestamp: "2026-12-21T05:00:00.000Z" }))).toBeUndefined();
    expect(seasonNote(message({ timestamp: "2027-01-12T10:59:00.000Z" }))).toBeUndefined();
    expect(seasonNote(message({ timestamp: "2027-01-12T11:00:00.000Z" }))).toContain("after");
  });
});

describe("Commit Overflow cards", () => {
  test("the card is last year's public profile embed without a timezone", () => {
    const embed = projectEmbed(profile, {
      name: "builder",
      iconUrl: avatarUrl({ id: OWNER, avatar: null }),
    });
    expect(embed.title).toBe("Commit Overflow Profile");
    expect(embed.author?.name).toBe("builder");
    expect(embed.author?.icon_url).toStartWith("https://cdn.discordapp.com/embed/avatars/");
    expect(embed.fields).toEqual([
      { name: "Total Commits", value: "12", inline: true },
      { name: "Commit Days", value: "3", inline: true },
      { name: "\u200b", value: "\u200b", inline: true },
      { name: "Current Streak", value: "1 day", inline: true },
      { name: "Longest Streak", value: "2 days", inline: true },
      { name: "\u200b", value: "\u200b", inline: true },
    ]);
    expect(embed.footer?.text).toBe("🟩 Commit Overflow 2026");
    expect(embed.footer?.text).not.toContain("America/");
    expect(embed.timestamp).toBeDefined();
    expect(renderEmbedsSchema.parse([embed])).toHaveLength(1);
  });

  test("queues one embed per tool call, in order, within Discord's limits", async () => {
    const redis = fakeRedis();
    expect(await deliveryEmbeds(redis, "d1")).toBeUndefined();
    expect(await queueEmbed(redis, "d1", "call-0", { title: "first" })).toBe(true);
    expect(await queueEmbed(redis, "d1", "call-0", { title: "retried" })).toBe(true);
    expect((await deliveryEmbeds(redis, "d1"))?.map((e) => e.title)).toEqual(["retried"]);
    for (let i = 1; i < 10; i++) {
      expect(await queueEmbed(redis, "d1", `call-${i}`, { title: `card ${i}` })).toBe(true);
    }
    expect(await queueEmbed(redis, "d1", "call-10", { title: "eleventh" })).toBe(false);
    expect(await deliveryEmbeds(redis, "d1")).toHaveLength(10);

    const cards = fakeRedis();
    for (let i = 0; i < 10; i++) await queueEmbed(cards, "d2", `call-${i}`, projectEmbed(profile));
    expect(await deliveryEmbeds(cards, "d2")).toHaveLength(10);

    const full = fakeRedis();
    const bulky = { title: "card", description: "x".repeat(700) };
    for (let i = 0; i < 10; i++) await queueEmbed(full, "d3", `call-${i}`, bulky);
    const delivered = (await deliveryEmbeds(full, "d3")) ?? [];
    expect(delivered.length).toBeLessThan(10);
    expect(renderEmbedsSchema.safeParse(delivered).success).toBe(true);
  });
});
