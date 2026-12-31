/** @fileoverview Run the same application through two Discord sessions and independent Redis handoffs. */

import { expect, test } from "bun:test";

import { DISCORD_IDS } from "@wack/discord/constants.ts";
import { guildId } from "@wack/discord/members.ts";
import { fixture } from "@wack/verification/redis.ts";
import { panic, Result } from "better-result";
import { ChannelType, Message, SnowflakeUtil } from "discord.js";

import { agentButton } from "../../../agent/gateway/index.ts";
import { Intake } from "../../../agent/gateway/intake.ts";
import { Interactions } from "../../../agent/gateway/interactions.ts";
import { Ledger as Gateway } from "../../../agent/gateway/ledger.ts";
import { Relationships } from "../../../agent/gateway/relationships.ts";
import type { Settings } from "../../../agent/gateway/settings.ts";
import { Ledger as Community } from "../../coordination.ts";
import { submission } from "../../events/auto-thread.ts";
import { createDeduplicator } from "../../framework/dedup.ts";
import { dispatch, dispatchBadge } from "../../framework/dispatch.ts";
import { paths } from "../../verification/ownership.ts";
import { bot, pilot } from "../fixture.ts";
import { config, fixture as discord } from "../interaction.ts";

const gatewayConfig: Settings = {
  ...config,
  EVE_SERVICE_URL: "http://127.0.0.1",
  AGENT_INGRESS_SECRET: "a".repeat(32),
};

type Session = ReturnType<typeof discord>;
type Trace = ReturnType<typeof paths>[number];
type Kind = Trace[number]["state"]["event"];

function message(box: Session, content: string, id = pilot.parent) {
  const room = { id, guildId, type: ChannelType.GuildText, isThread: () => false };
  Object.assign(box.client.channels, { resolve: () => room });
  const post = Reflect.construct(Message, [
    box.client,
    {
      id: SnowflakeUtil.generate().toString(),
      guild_id: guildId,
      channel_id: room.id,
      author: { id: pilot.owner, username: "Builder", bot: false },
      content,
      mentions: content.startsWith("<@") ? [{ id: bot, username: "Wack", bot: true }] : [],
      attachments: [],
      embeds: [],
      type: 0,
      flags: 0,
    },
  ]);
  if (!(post instanceof Message)) return panic("Missing Discord message");
  return post;
}

function input(box: Session, event: Kind) {
  switch (event) {
    case "command":
      return box.entry("ping");
    case "autocomplete":
      return box.entry("image-drop", { source: "autocomplete" });
    case "button":
      return box.entry("badge", { source: "button" });
    case "review":
      return box.entry("wack", {
        source: "button",
        customId: "wack:" + "ab".repeat(32) + ":approve",
      });
    case "chat":
      return message(box, "<@" + bot + "> meowdy");
    case "ship":
      return message(
        box,
        "I built a new machine with friends https://example.org",
        DISCORD_IDS.channels.SHIP,
      );
    case "unknown":
      return box.entry("other", { source: "button" });
  }
}

function replay(box: Session, event: Kind, calls: string[]) {
  const item = input(box, event);
  // Only the first review defer can succeed, including across sessions.
  const taken = new Error("Interaction already acknowledged");
  if (!(item instanceof Message))
    Object.assign(item, {
      async deferUpdate() {
        if (calls.includes("agent")) AbortSignal.abort(taken).throwIfAborted();
        calls.push("agent");
      },
    });
  return async (gateway: Gateway, community: Community) => {
    if (item instanceof Message) {
      const intake = new Intake(gatewayConfig, new Relationships(gateway));
      const job = await intake.receive(item);
      if (
        job !== "ignore" &&
        job !== "denied" &&
        (await gateway.admit(job.source, JSON.stringify(job)))
      )
        calls.push("agent");
      const rooms = {
        ship: DISCORD_IDS.channels.SHIP,
        checkpoint: DISCORD_IDS.channels.CHECKPOINTS,
      };
      if (
        submission(rooms, item.channelId) !== "other" &&
        (await createDeduplicator(community).claim("auto-thread:" + item.id))
      )
        calls.push("bot");
      return;
    }
    const before = box.calls.length;
    await dispatch(item, box.registry, config, community, box.read);
    if (item.isButton())
      await dispatchBadge(item, config, community, async () => {
        box.calls.push("badge");
      });
    if (box.calls.length > before) calls.push("bot");
    if (!agentButton(item)) return;
    const review = new Interactions(box.client, gatewayConfig, gateway);
    const result = await Result.tryPromise(() => review.receive(item));
    if (Result.isError(result)) expect(result.error.cause).toBe(taken);
  };
}

async function rehearse(path: Trace) {
  await using db = fixture();
  await using box = discord();
  const event = path[0]?.state.event ?? panic("Missing event");
  const first = new Gateway(db.redis, db.namespace);
  const other = new Community(db.redis, db.namespace);
  const next = new Gateway(db.redis, db.namespace);
  const replacement = new Community(db.redis, db.namespace);
  expect(await Promise.all([first.acquire(), other.acquire()])).toEqual([true, true]);
  expect(await Promise.all([next.acquire(), replacement.acquire()])).toEqual([false, false]);
  const calls: string[] = [];
  const deliver = replay(box, event, calls);
  let gateway = first;
  let community = other;
  let advanced = false;
  for (const { action, state } of path) {
    if (action === "RestartGateway") {
      await db.redis.expire(db.lease, 0);
      expect(await next.acquire()).toBe(true);
      expect(await first.renew()).toBe(false);
      gateway = next;
    } else if (action === "RestartCommunity") {
      await db.redis.expire("{" + db.namespace + "}:community:writer", 0);
      expect(await replacement.acquire()).toBe(true);
      expect(await other.renew()).toBe(false);
      community = replacement;
    } else if (action) advanced = true;
    expect(await Promise.all([gateway.renew(), community.renew()])).toEqual([true, true]);
    if (advanced) {
      // Try the stale and standby clients before the current lease holders.
      const before = calls.length;
      await deliver(gateway === first ? next : first, community === other ? replacement : other);
      expect(calls.length).toBe(before);
      await deliver(gateway, community);
      await deliver(gateway, community);
    }
    expect({
      phase: calls[0] ?? (advanced ? "ignored" : "open"),
      calls: calls.length,
      event,
      gateway: gateway === first ? 1 : 2,
      community: community === other ? 1 : 2,
    }).toEqual(state);
  }
}

for (const path of paths()) {
  test.skipIf(!process.env.REDIS_TEST_URL)("Discord ownership " + path[0]?.state.event, async () =>
    rehearse(path),
  );
}
