/** @fileoverview Validate DM transcripts and aggregate counts against the real migration. */
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";

import { createClient, type Client } from "@libsql/client";
import { buildDb, welcomeMilestones, welcomeTurns } from "@repo/shared/db";
import type { WelcomeRecord } from "@repo/shared/welcome";

import { welcomeResponse } from "../../agent/lib/welcome/chat.ts";
import {
  forgetWelcome,
  pruneWelcome,
  recentWelcome,
  recordWelcome,
} from "../../agent/lib/welcome/store.ts";

const clients: Client[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

async function fixture() {
  const client = createClient({ url: "file::memory:" });
  clients.push(client);
  await client.executeMultiple(
    await Bun.file(join(import.meta.dir, "../../../shared/migrations/0003_welcome.sql")).text(),
  );
  return buildDb(client);
}

const session = crypto.randomUUID();
const profile = { goal: "browse", interests: ["hardware"], stage: "unknown" } as const;
function row(text: string): WelcomeRecord {
  return {
    kind: "record",
    session,
    milestones: ["answered", "recommended"],
    turn: {
      id: crypto.randomUUID(),
      input: text,
      via: "chat",
      output: "try this project!!",
      choices: { ...profile, interests: [...profile.interests] },
    },
  };
}

test("replayed writes preserve a single milestone and each distinct conversation turn", async () => {
  const db = await fixture();
  const first = row("i like robots");
  await recordWelcome(db, first, 1);
  await recordWelcome(db, first, 2);
  await recordWelcome(db, row("tell me more"), 3);
  expect(await db.select().from(welcomeTurns)).toHaveLength(2);
  expect(await db.select().from(welcomeMilestones)).toHaveLength(2);
  expect((await recentWelcome(db, session)).map((turn) => turn.input)).toEqual([
    "i like robots",
    "tell me more",
  ]);
  expect(await recentWelcome(db, crypto.randomUUID())).toHaveLength(0);
});

test("agent endpoint validates choices before recording or interpreting a DM", async () => {
  const db = await fixture();
  const request = (body: unknown) =>
    new Request("http://localhost/discord/welcome", { method: "POST", body: JSON.stringify(body) });
  const chat = {
    kind: "chat",
    session,
    choices: profile,
    text: "is Hack Night open to beginners?",
  };
  const answer = {
    reply: "yes!! :D",
    choices: { ...profile, goal: "night", interests: ["hardware"] },
  } as const;
  const reply = await welcomeResponse(request(chat), db, async () => ({
    ...answer,
    choices: { ...answer.choices, interests: ["hardware"] },
  }));
  expect(await reply.text()).toBe(JSON.stringify(answer));
  expect((await welcomeResponse(request({ ...chat, choices: { goal: "admin" } }), db)).status).toBe(
    400,
  );
  expect((await welcomeResponse(request(row("hey")), db)).status).toBe(200);
  expect(await db.select().from(welcomeTurns)).toHaveLength(1);
});

test("forget removes one session's transcript and prune removes old turns", async () => {
  const db = await fixture();
  await recordWelcome(db, row("old"), 1);
  await recordWelcome(db, row("new"), 10);
  const other = { ...row("someone else"), session: crypto.randomUUID() };
  await recordWelcome(db, other, 10);
  await pruneWelcome(db, 5);
  expect((await db.select().from(welcomeTurns)).map((turn) => turn.input).sort()).toEqual([
    "new",
    "someone else",
  ]);
  await forgetWelcome(db, session);
  expect((await db.select().from(welcomeTurns)).map((turn) => turn.input)).toEqual([
    "someone else",
  ]);
  expect(await db.select().from(welcomeMilestones)).not.toHaveLength(0);
  const request = (body: unknown) =>
    new Request("http://localhost/discord/welcome", { method: "POST", body: JSON.stringify(body) });
  expect(
    (await welcomeResponse(request({ kind: "forget", session: other.session }), db)).status,
  ).toBe(200);
  expect(await db.select().from(welcomeTurns)).toHaveLength(0);
  expect((await welcomeResponse(request({ kind: "prune" }), db)).status).toBe(200);
});
