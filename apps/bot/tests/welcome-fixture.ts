/** @fileoverview Use the actual SQL migration with an isolated client for each journey. */
import assert from "node:assert/strict";

import { createClient } from "@libsql/client";
import { DISCORD_GUILD_ID } from "@wack/discord/constants.ts";

import { screen } from "../welcome/index.ts";
import { WelcomeStore } from "../welcome/store.ts";
import { bot, pilot } from "./fixture.ts";

export const joined = Date.UTC(2026, 11, 29, 18);
export const member = {
  id: pilot.owner,
  guild: { id: DISCORD_GUILD_ID },
  user: { bot: false },
  pending: false,
  joinedTimestamp: joined,
  flags: { has: () => false },
};

/** Observe the durable claim separately from the Discord acknowledgement. */
export async function welcomeFixture() {
  const db = createClient({ url: "file::memory:" });
  await db.executeMultiple(
    await Bun.file(import.meta.dir + "/../../../migrations/0015_welcome.sql").text(),
  );
  const store = new WelcomeStore(db, bot);
  const journey = { store, renew: async () => true, read: async () => [] };
  async function current() {
    const result = await store.find(member.id);
    assert.ok(result);
    return result;
  }
  async function enter() {
    await screen(journey, member, true, joined, async () => {});
    return current();
  }
  return {
    store,
    journey,
    current,
    enter,
    [Symbol.dispose]() {
      db.close();
    },
  };
}
