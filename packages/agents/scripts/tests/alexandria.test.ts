import { expect, test } from "bun:test";
import { join } from "node:path";

import { DISCORD_IDS } from "@repo/shared/discord";
import { jsonCodec } from "@repo/shared/json";
import { z } from "zod";

import { authFor } from "../../agent/lib/discord/auth.ts";
import { renderFooter } from "../../agent/lib/discord/render-intent.ts";
import {
  acceptAlexandriaResult,
  appendStreamingMessage,
  beginDiscordTurn,
  completeStreamingMessage,
  initialDiscordState,
  markAlexandriaRequested,
  terminalPresentation,
  visibleText,
} from "../../agent/lib/discord/state.ts";
import { skills } from "../../agent/skills/alexandria.ts";
import { archiveInput } from "../../agent/tools/alexandria.ts";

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
      threadId: destination === parent ? undefined : destination,
    },
  );
}

test("organizer access, archive requests and redaction work in isolation", () => {
  const child = Bun.spawnSync(
    [process.execPath, "--no-env-file", join(import.meta.dir, "fixtures/alexandria.ts")],
    {
      env: {
        AGENT_INGRESS_SECRET: "test",
        BOT_URL: "https://bot.invalid",
        BOT_INGRESS_SECRET: "test",
        TURSO_DATABASE_URL: "file::memory:",
        ALEXANDRIA_WACK_TOKEN: "a".repeat(32),
        EXA_API_KEY: "test",
        DISCORD_BOT_CLIENT_ID: "1300000000000000004",
        REDIS_URL: "redis://127.0.0.1:1",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
}, 35_000);

test("an explicit request cannot stream a claim on the strength of a skill load", () => {
  const state = initialDiscordState();
  const current = auth([organizer], thread, "use Alexandria to find the acrylic messages");
  beginDiscordTurn(state, "turn-1", current);
  expect(state.alexandria).toBe("requested");

  appendStreamingMessage(state, { partId: "draft", kind: "text", delta: "I checked Alexandria" });
  completeStreamingMessage(state, {
    partId: "draft",
    kind: "text",
    phase: "reply",
    value: "I checked Alexandria",
  });
  expect(visibleText(state)).toBe("");
  acceptAlexandriaResult(state, { ok: false, error: "Unavailable" });
  expect(state.alexandria).toBe("requested");
  expect(terminalPresentation(state, "completed").text).toContain("No archive result");
  acceptAlexandriaResult(state, { source: "Alexandria", result: "source message" });
  expect(state.alexandria).toBe("read");
  appendStreamingMessage(state, { partId: "lead", kind: "text", delta: "I'll open the sources" });
  completeStreamingMessage(state, {
    partId: "lead",
    kind: "text",
    phase: "narration",
    value: "I'll open the sources",
  });
  expect(visibleText(state)).toBe("");
  completeStreamingMessage(state, {
    partId: "answer",
    kind: "text",
    phase: "reply",
    value: "The original says...",
  });
  expect(visibleText(state)).toBe("The original says...");
  expect(renderFooter({ alexandria: true, tokens: 2_725_441 })).toBe(
    "Alexandria · 2,725,441 tokens",
  );
  beginDiscordTurn(state, "turn-2", auth([], parent, "Hello"));
  expect(state.alexandria).toBeUndefined();
  appendStreamingMessage(state, { partId: "greeting", kind: "text", delta: "Hello!" });
  expect(visibleText(state)).toBe("Hello!");
  expect(renderFooter({})).not.toContain("Alexandria");
});

test("a later archive call removes earlier narration and ignores interrupted replies", () => {
  const state = initialDiscordState();
  beginDiscordTurn(state, "turn-1", auth([organizer]));
  appendStreamingMessage(state, { partId: "lead", kind: "text", delta: "Looking" });
  markAlexandriaRequested(state);
  expect(visibleText(state)).toBe("");
  acceptAlexandriaResult(state, { source: "Alexandria", result: "source message" });
  completeStreamingMessage(state, {
    partId: "answer",
    kind: "text",
    phase: "reply",
    value: "Incomplete",
    interrupted: true,
  });
  expect(terminalPresentation(state, "cancelled").text).toBe("");
  expect(renderFooter({ toolCalls: 2 })).toBe("2 root actions");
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
    const inputs = jsonCodec(
      z.array(z.record(z.string(), z.union([z.string(), z.array(z.string())]))).min(1),
    ).safeParse(block);
    expect(inputs.success).toBe(true);
    for (const example of inputs.data ?? []) {
      const request = archiveInput.safeParse(
        "sql" in example ? example : { question: "What did we decide?", lead: example },
      );
      expect(request.success).toBe(true);
    }
  }
});
