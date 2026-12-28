import { afterAll, expect, test } from "bun:test";

import { DISCORD_IDS } from "@repo/shared/discord";
import { z } from "zod";

import { authFor } from "../../agent/lib/discord/auth.ts";
import { renderFooter } from "../../agent/lib/discord/render-intent.ts";
import {
  appendStreamingMessage,
  beginDiscordTurn,
  completeStreamingMessage,
  initialDiscordState,
} from "../../agent/lib/discord/state.ts";

async function loadArchive() {
  const defaults = {
    AGENT_INGRESS_SECRET: "test",
    BOT_URL: "https://bot.invalid",
    BOT_INGRESS_SECRET: "test",
    TURSO_DATABASE_URL: "file::memory:",
    ALEXANDRIA_WACK_TOKEN: "a".repeat(32),
    REDIS_URL: "redis://localhost",
  };
  const missing = Object.entries(defaults).filter(([key]) => process.env[key] === undefined);
  // CI skips validation, so the imported env still reads process.env at test time.
  afterAll(() => {
    for (const [key] of missing) Reflect.deleteProperty(process.env, key);
  });
  for (const [key, value] of missing) process.env[key] = value;
  return Promise.all([
    import("../../agent/lib/policy/core-tools.ts"),
    import("../../agent/skills/alexandria.ts"),
    import("../../agent/tools/alexandria.ts"),
  ]);
}

const [{ isCoreToolVisible }, { skills }, { archiveInput }] = await loadArchive();
const parent = "1300000000000000001";
const thread = "1300000000000000002";
const user = "1300000000000000003";
const organizer = DISCORD_IDS.roles.ORGANIZER;
function auth(roles: string[], destination = parent, content = "") {
  return authFor(
    { userId: user, username: "casey", nickname: "Casey", memberRoles: roles },
    {
      channelId: parent,
      messageId: "question",
      content,
      dispatchId: "test",
      renderChannelId: destination,
      ...(destination === parent ? {} : { threadId: destination }),
    },
  );
}

test("only the requesting organizer can use Alexandria in both channels and threads", () => {
  for (const roles of [[], [DISCORD_IDS.roles.ADMIN], [DISCORD_IDS.roles.HACK_BISHOP]]) {
    expect(isCoreToolVisible("alexandria", auth(roles))).toBe(false);
  }
  for (const roles of [[organizer], [organizer, DISCORD_IDS.roles.ADMIN]]) {
    expect(isCoreToolVisible("alexandria", auth(roles))).toBe(true);
    expect(isCoreToolVisible("alexandria", auth(roles, thread))).toBe(true);
  }
  const current = auth([organizer]);
  for (const change of [
    { source: "scheduled" },
    { guildId: parent },
    { approvalRequesterId: user },
  ]) {
    expect(
      isCoreToolVisible("alexandria", {
        ...current,
        attributes: { ...current.attributes, ...change },
      }),
    ).toBe(false);
  }
});

test("an explicit request cannot stream a claim on the strength of a skill load", () => {
  const state = initialDiscordState();
  const current = auth([organizer], thread, "use Alexandria to find the acrylic messages");
  beginDiscordTurn(state, current.attributes, 1);
  expect(state.alexandria).toBe("requested");
  expect(isCoreToolVisible("web_search", current)).toBe(false);
  appendStreamingMessage(state, { messageSoFar: "I checked Alexandria" });
  completeStreamingMessage(state, { message: "I checked Alexandria" });
  expect(state.text).toBe("");
  state.alexandria = "read";
  appendStreamingMessage(state, { messageSoFar: "I'll open the sources" });
  completeStreamingMessage(state, { message: "I'll open the sources", finishReason: "tool-calls" });
  expect(state.text).toBe("");
  completeStreamingMessage(state, { message: "The original says...", finishReason: "stop" });
  expect(state.text).toBe("The original says...");
  expect(renderFooter({ alexandria: true, tokens: 2_725_441 })).toBe(
    "Alexandria · 2,725,441 tokens",
  );
  beginDiscordTurn(state, auth([], parent, "Hello").attributes, 2);
  expect(state.alexandria).toBeUndefined();
  appendStreamingMessage(state, { messageSoFar: "Hello!" });
  expect(state.text).toBe("Hello!");
  expect(renderFooter({})).not.toContain("Alexandria");
});

test("the archive accepts one lookup at a time", () => {
  expect(archiveInput.safeParse({ question: "What did we decide?" }).success).toBe(true);
  expect(archiveInput.safeParse({ question: user, action: "context" }).success).toBe(true);
  expect(archiveInput.safeParse({ question: "no id", action: "related" }).success).toBe(false);
  expect(archiveInput.safeParse({ question: "q", sql: "select 1" }).success).toBe(false);
  expect(archiveInput.safeParse({}).success).toBe(false);
});

test("every association guide works through the same root tool", () => {
  expect(skills).toHaveLength(9);
  const guide = skills.find((s) => s.name === "alexandria")?.doc;
  for (const skill of skills) {
    if (skill.name === "alexandria") continue;
    expect(guide).toContain("`" + skill.name + "`");
    const block = skill.doc.match(/```json\s+([\s\S]*?)\s+```/u)?.[1];
    const inputs = z
      .array(z.record(z.string(), z.unknown()))
      .min(1)
      .parse(JSON.parse(block ?? "[]"));
    for (const example of inputs) {
      const request = archiveInput.safeParse(
        "sql" in example ? example : { question: "What did we decide?", lead: example },
      );
      expect(request.success).toBe(true);
    }
  }
});
