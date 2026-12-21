/* oxlint-disable unicorn/no-null -- the site sends null for absent profile fields and projects. */
import { describe, expect, test } from "bun:test";

import { UserRole } from "@repo/shared/discord";
import { z } from "zod";

import { notificationsReply, viewReply } from "./commit-overflow.ts";

const ME = "1300000000000000001";
const THEM = "1300000000000000002";
const days = Array.from({ length: 22 }, (_, i) =>
  new Date(Date.UTC(2026, 11, 21 + i)).toISOString().slice(0, 10),
);
const profile = {
  season: "2026",
  handle: "builder",
  displayName: "Builder",
  title: "Terminal emulator",
  description: "Writing a terminal emulator.",
  url: null,
  thread: "1300000000000000003",
  page: "https://commit.purduehackers.com/@builder",
  threadUrl: "https://discord.com/channels/1/2",
  avatar: "https://commit.purduehackers.com/api/avatar/builder.png",
  cover: null,
  coverDithered: false,
  created: 1,
  start: days[0],
  end: days.at(-1),
  today: days[3],
  activity: days.map((day, i) => ({ day, updates: [2, 0, 9, 1][i] ?? 0 })),
  stats: { total: 3, longest: 2, current: 1 },
  updates: 12,
  goal: 10,
  recent: [],
};

function site(responses: Record<string, Response>) {
  const actions: string[] = [];
  const request = async (_url: string | URL | Request, init?: RequestInit) => {
    const { action } = z
      .object({ action: z.string() })
      .parse(JSON.parse(z.string().parse(init?.body)));
    actions.push(action);
    return responses[action] ?? new Response(undefined, { status: 500 });
  };
  return { actions, fetch: Object.assign(request, { preconnect: fetch.preconnect }) };
}

const deps = (fetcher: typeof fetch, optedOut: string[] = []) => ({
  redis: { sismember: async (_key: string, id: string) => Number(optedOut.includes(id)) },
  secret: "secret",
  fetch: fetcher,
});
const me = { id: ME, role: UserRole.Public };
const owner = (id: string) => ({
  id,
  username: "builder",
  avatar: `https://cdn.discordapp.com/avatars/${id}/a.png?size=256`,
});
const json = (body: unknown) => Response.json(body);

describe("/commit-overflow view", () => {
  test("shows a member their own card as an embed", async () => {
    const { fetch: fetcher, actions } = site({ profile: json(profile) });
    const reply = await viewReply(me, owner(ME), deps(fetcher));
    expect(actions).toEqual(["profile"]);
    expect("embeds" in reply && reply.embeds[0]).toMatchObject({
      title: "Commit Overflow Profile",
      author: { name: "builder", icon_url: owner(ME).avatar },
      fields: [
        { name: "Total Commits", value: "12", inline: true },
        { name: "Commit Days", value: "3", inline: true },
        { name: "\u200b", value: "\u200b", inline: true },
        { name: "Current Streak", value: "1 day", inline: true },
        { name: "Longest Streak", value: "2 days", inline: true },
        { name: "\u200b", value: "\u200b", inline: true },
      ],
      footer: { text: "🟩 Commit Overflow 2026" },
    });
    expect("embeds" in reply && reply.embeds[0]?.footer?.text).not.toContain("America/");
  });

  test("only admins can look up someone else", async () => {
    const { fetch: fetcher, actions } = site({ profile: json(profile) });
    const denied = await viewReply(me, owner(THEM), deps(fetcher));
    expect("content" in denied && denied.content).toContain("Only admins");
    expect(actions).toEqual([]);
    const organizer = await viewReply(
      { id: ME, role: UserRole.Organizer },
      owner(THEM),
      deps(fetcher),
    );
    expect("content" in organizer && organizer.content).toContain("Only admins");
    const admin = await viewReply({ id: ME, role: UserRole.Admin }, owner(THEM), deps(fetcher));
    expect("embeds" in admin).toBe(true);
  });

  test("respects opt-outs and missing projects", async () => {
    const { fetch: fetcher } = site({ profile: Response.json(null) });
    const off = await viewReply(me, owner(ME), deps(fetcher, [ME]));
    expect("content" in off && off.content).toContain("publishing is off");
    const none = await viewReply(me, owner(ME), deps(fetcher));
    expect("content" in none && none.content).toContain("No public project yet");
  });

  test("falls back to the text summary on a site without the profile read", async () => {
    const { fetch: fetcher, actions } = site({
      profile: new Response(undefined, { status: 400 }),
      view: json({ handle: "builder", updates: 12, days: 3, goal: 10 }),
    });
    const reply = await viewReply(me, owner(ME), deps(fetcher));
    expect(actions).toEqual(["profile", "view"]);
    expect("content" in reply && reply.content).toContain("7 more days to earn the badge.");
  });
});

describe("/commit-overflow notifications", () => {
  test("defaults on and can be disabled with enable:false", async () => {
    const off = new Set<string>();
    const redis = {
      sismember: async (_key: string, id: string) => Number(off.has(id)),
      sadd: async (_key: string, id: string) => Number(off.add(id) && 1),
      srem: async (_key: string, id: string) => Number(off.delete(id)),
    };
    expect(await notificationsReply(ME, undefined, redis)).toContain("reminders are **on**");
    expect(await notificationsReply(ME, false, redis)).toContain("reminders are **off**");
    expect(await notificationsReply(ME, undefined, redis)).toContain("enable:true");
    expect(await notificationsReply(ME, true, redis)).toContain("reminders are **on**");
  });
});
