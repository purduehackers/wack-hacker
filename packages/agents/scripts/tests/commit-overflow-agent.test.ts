/* oxlint-disable unicorn/no-null -- Discord sends a null id for standard emoji. */
import { describe, expect, test } from "bun:test";

import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { MessageType } from "discord-api-types/v10";
import sharp from "sharp";

import { cardAlt, cardSvg, renderCard } from "../../agent/subagents/commit-overflow/lib/card.ts";
import {
  ANNOUNCEMENT_THREAD,
  FORUM,
  isOwnerPost,
  markerEmojis,
  parseMessageRef,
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
};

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

  test("warns when the site will not count a post's day", () => {
    expect(seasonNote(message({ timestamp: "2026-12-21T04:59:00.000Z" }))).toContain("before");
    expect(seasonNote(message({ timestamp: "2026-12-21T05:00:00.000Z" }))).toBeUndefined();
    expect(seasonNote(message({ timestamp: "2027-01-12T10:59:00.000Z" }))).toBeUndefined();
    expect(seasonNote(message({ timestamp: "2027-01-12T11:00:00.000Z" }))).toContain("after");
  });

  test("the card escapes and fits member text, and renders a 1200×675 PNG", async () => {
    const svg = cardSvg(profile);
    expect(svg).toContain("A &lt;very&gt; long project title");
    expect(svg).not.toContain("<very>");
    expect(svg).not.toContain("🎄");
    expect(svg).toContain("+2");
    expect(svg).toContain("DAY 4 OF 22");
    const png = await renderCard(profile);
    expect(await sharp(png).metadata()).toMatchObject({ format: "png", width: 1200, height: 675 });
    expect(cardAlt(profile)).toContain("3 of 10 badge days");
  });
});
