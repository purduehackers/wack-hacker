/** @fileoverview Replay a real Discord screening transition and the SQL reminder races in Welcome.tla. */
import assert from "node:assert/strict";

import { DISCORD_IDS } from "@wack/discord/constants.ts";
import { via } from "@wack/verification/check.ts";

import { joined, member, welcomeFixture } from "../tests/welcome-fixture.ts";
import { activity } from "../welcome/activity.ts";
import { screen } from "../welcome/index.ts";
import { answer } from "../welcome/journey.ts";
import { day } from "../welcome/store.ts";

export const coverage = ["stopped", "posted", "reminded", "stopped"];
export const requiredSteps = [
  "Claim Deliver Project Stop",
  "Project Post",
  "Project Remind",
  "Forward Stop",
];
export const witnesses = {
  screening: "Claim",
  duplicate: "Deliver Claim Deliver",
  early: "Remind",
  ignored: "Deliver Remind",
  posted: "Post Remind",
  stopped: "Stop Remind",
  repeat: "Remind Remind",
  late: "Stop Project",
};

async function path(end: "Stop" | "Post" | "Remind" | "Interrupt") {
  using box = await welcomeFixture();
  const { store, current, journey } = box;
  let greetings = 0;
  let reminders = 0;
  async function observe() {
    const state = await current();
    let phase: string = state.phase;
    if (phase === "active") {
      if (state.project) phase = "project";
      if (state.posted) phase = "posted";
      if (state.reminded) phase = "reminded";
    }
    return { phase, greetings, reminders, bad: false };
  }
  await screen(journey, { ...member, pending: true }, true, joined, async () =>
    assert.fail("pending member"),
  );
  const trace = [await observe()];
  await screen(journey, member, false, joined, async () => {
    trace.push(await observe());
    greetings++;
  });
  await screen(journey, member, true, joined, async () => assert.fail("duplicate"));
  trace.push(await observe());
  const state = await current();
  const due = joined + day + 10;
  assert.equal(await store.remind(state.id, due), undefined);
  if (end === "Interrupt") {
    const read = async () => [
      {
        id: "ship",
        author: "peer",
        username: "peer",
        at: joined,
        url: "https://discord.com",
        text: "i made a puzzle game this week",
        replies: 0,
      },
    ];
    await answer(
      { ...journey, read },
      {
        state,
        event: "interrupted",
        input: { key: `welcome:${state.id}:0:browse` },
        now: joined + 10,
        async send(message) {
          assert.ok("forward" in message, "no controls after stop");
          assert.equal(message.forward.message, "ship");
          trace.push({ ...(await observe()), phase: "forwarded" });
          await store.stop(member.id);
        },
      },
    );
    trace.push(await observe());
    return via(trace, "Claim", "Deliver", "Forward", "Stop");
  }
  await answer(
    journey,
    {
      state,
      event: "project",
      input: { text: "i make games" },
      now: joined + 10,
      send: async () => {},
    },
    undefined,
    async () => ({ profile: { goal: "people", topics: ["games"] }, reply: "" }),
  );
  trace.push(await observe());
  assert.equal(await store.remind(state.id, due - 1), undefined);
  if (end === "Post")
    await activity(
      store,
      { author: member.id, id: "post", room: DISCORD_IDS.channels.HACK_NIGHT, at: due, url: "" },
      journey.read,
      async () => {},
    );
  if (end === "Stop") await store.stop(member.id);
  const claims = await Promise.all([store.remind(state.id, due), store.remind(state.id, due)]);
  reminders = claims.filter(Boolean).length;
  trace.push(await observe());
  return via(trace, "Claim", "Deliver", "Project", end);
}

/** Both reminder contenders read the same candidate before the final database update. */
export async function paths() {
  return [await path("Stop"), await path("Post"), await path("Remind"), await path("Interrupt")];
}
