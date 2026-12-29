/** @fileoverview Exercise writer fencing, deferred receipts and crash recovery without live posts. */
import { expect, mock, test } from "bun:test";

import { panic, Result } from "better-result";
import { MessageFlags, RESTJSONErrorCodes, Routes } from "discord-api-types/v10";
import { DiscordAPIError } from "discord.js";

import { Transient } from "../../../shared/core/errors.ts";
import { createSocialDelivery, deliverSocialPosts } from "./deliver.ts";
import { socialEmbed } from "./embeds.ts";
import type { SocialLease, SocialState } from "./store.ts";
import type { SocialPost, SocialSource } from "./types.ts";

const NOW = Date.parse("2026-10-09T04:31:00Z");
const CHANNEL = "1416915165609463888";
const BOT = "1115068381649961060";
const MESSAGE = "1562371234185781248";
const post: SocialPost = {
  id: "reel-id",
  url: "https://www.instagram.com/reel/example/",
  title: "New Instagram video",
  text: "Come to Hack Night!",
  publishedAt: new Date(NOW - 60_000).toISOString(),
};
const source: SocialSource = {
  id: "instagram",
  account: "account-id",
  name: "Instagram",
  profileUrl: "https://www.instagram.com/purduehackers/",
  history: "paginated",
  read: async () => Result.ok([post]),
};

type Failure = "send-response" | "publish-response" | "completion-save";

type Fault =
  | Failure
  | "initial-save"
  | "access"
  | "lease"
  | "publish-rejected"
  | "publish-save"
  | "publish-lease"
  | "bad-receipt"
  | "ambiguous-save";

function harness(failure?: Fault, crosspost = true) {
  let state: SocialState = {
    version: 1,
    account: source.account,
    baselineAt: NOW - 60_000,
    checkedAt: NOW,
    pollRetryAt: 0,
    knownIds: [post.id],
    pending: [{ post, attempts: 0, retryAt: NOW }],
  };
  const messages: {
    id: string;
    channel_id: string;
    nonce?: string;
    flags: number;
    author: { id: string };
    timestamp: string;
    embeds: ReturnType<typeof socialEmbed>[];
  }[] = [];
  const operations: string[] = [];
  let failed = false;
  const failOnce = (at: typeof failure) => {
    if (failure !== at || failed) return false;
    failed = true;
    return true;
  };
  const rejected = mock(async () => undefined).mockRejectedValue(new Error(`simulated ${failure}`));
  const lease: SocialLease = {
    load: async () => Result.ok(structuredClone(state)),
    save: async (next) => {
      if (next.pending[0]?.publishAttemptedAt && failOnce("publish-save"))
        return Result.err(
          new Transient({ operation: "lease", detail: "publish reservation failed" }),
        );
      if (failOnce(next.pending.length === 0 ? "completion-save" : "initial-save")) {
        return Result.err(new Transient({ operation: "lease", detail: "save failed" }));
      }
      state = structuredClone(next);
      if (failOnce("ambiguous-save"))
        return Result.err(new Transient({ operation: "lease", detail: "save not acknowledged" }));
      return Result.ok();
    },
    renew: async () => Result.ok(),
  };
  const delivery = createSocialDelivery(
    {
      user: { id: BOT },
      rest: {
        get: async (route) => {
          operations.push("history");
          if (route === Routes.channelMessage(CHANNEL, MESSAGE))
            return structuredClone(messages[0]);
          return structuredClone(messages);
        },
        post: async (route) => {
          if (route === Routes.channelMessages(CHANNEL)) {
            operations.push("send");
            const message = {
              id: MESSAGE,
              channel_id: CHANNEL,
              flags: 0,
              author: { id: BOT },
              timestamp: new Date(NOW).toISOString(),
              embeds: [socialEmbed(source, post)],
            };
            messages.unshift(message);
            if (failOnce("send-response")) return rejected();
            return structuredClone(message);
          }
          const message = messages.find(
            (entry) => route === Routes.channelMessageCrosspost(CHANNEL, entry.id),
          );
          if (message === undefined) return panic(`unexpected route: ${route}`);
          operations.push("publish");
          if (failOnce("publish-rejected")) return rejected();
          if (failOnce("bad-receipt")) return { id: BOT, flags: MessageFlags.Crossposted };
          message.flags |= MessageFlags.Crossposted;
          if (failOnce("publish-response")) return rejected();
          return structuredClone(message);
        },
      },
    },
    CHANNEL,
    async () => {
      operations.push("guard");
      if (failOnce("access"))
        return Result.err(new Transient({ operation: "access", detail: "expired" }));
      return Result.ok();
    },
    crosspost,
    async () => !failOnce(operations.includes("send") ? "publish-lease" : "lease"),
  );
  return {
    run: (now = NOW) => deliverSocialPosts(source, lease, delivery, now),
    state: () => state,
    messages,
    operations,
  };
}

test("delivery sends and publishes before removing the pending post", async () => {
  const check = harness();
  expect(await check.run()).toEqual(Result.ok());
  expect(check.operations).toEqual(["guard", "send", "guard", "publish"]);
  expect(check.messages).toHaveLength(1);
  expect(check.messages[0]?.flags).toBe(MessageFlags.Crossposted);
  expect(check.state().pending).toHaveLength(0);
});

test("an organizer mirror never crossposts to announcement subscribers", async () => {
  const check = harness(undefined, false);
  expect(await check.run()).toEqual(Result.ok());
  expect(check.operations).toEqual(["guard", "send"]);
  expect(check.state().pending).toHaveLength(0);
});

test("a lost lease immediately after the reservation blocks a send", async () => {
  const check = harness("lease");
  expect(await check.run()).toMatchObject({ status: "error" });
  expect(check.messages).toHaveLength(0);
});

test("missing history after a lost acknowledgement cannot trigger a second send", async () => {
  const check = harness("send-response");
  await check.run();
  check.messages.length = 0;
  expect(await check.run(NOW + 180_000)).toMatchObject({
    status: "error",
    error: { _tag: "RecoveryRequired" },
  });
  expect(check.operations.filter((step) => step === "send")).toHaveLength(1);
  expect(check.state().pending).toHaveLength(1);
});

const failures: Failure[] = ["send-response", "publish-response", "completion-save"];
test.each(failures)("a lost %s is recovered without another message", async (failure) => {
  const check = harness(failure);
  expect(await check.run()).toMatchObject({ status: "error", error: { _tag: "Transient" } });
  expect(check.state().pending).toHaveLength(1);
  expect(check.state().pending[0]?.attempts).toBe(1);
  const beforeRetry = check.operations.length;
  expect(await check.run(NOW + 59_999)).toEqual(Result.ok());
  expect(check.operations).toHaveLength(beforeRetry);
  expect(await check.run(NOW + 60_000)).toEqual(Result.ok());
  expect(check.messages).toHaveLength(1);
  expect(check.messages[0]?.flags).toBe(MessageFlags.Crossposted);
  expect(check.state().pending).toHaveLength(0);
  expect(check.operations.filter((operation) => operation === "send")).toHaveLength(1);
  expect(check.operations.filter((operation) => operation === "publish")).toHaveLength(1);
});

test.each(["initial-save", "access"] as const)(
  "a failed %s prevents any Discord write",
  async (failure) => {
    const check = harness(failure);
    expect(await check.run()).toMatchObject({ status: "error", error: { _tag: "Transient" } });
    expect(check.messages).toHaveLength(0);
    expect(check.state().pending).toHaveLength(1);
    expect(await check.run(NOW + 180_000)).toEqual(Result.ok());
    expect(check.messages).toHaveLength(1);
  },
);

test.each([
  RESTJSONErrorCodes.ThisMessageWasAlreadyCrossposted,
  RESTJSONErrorCodes.MissingPermissions,
])("publication handles Discord error %s without hiding other errors", async (code) => {
  const error = new DiscordAPIError(
    { code, message: "simulated Discord response" },
    code,
    400,
    "POST",
    `https://discord.com/api/v10${Routes.channelMessageCrosspost(CHANNEL, "message-id")}`,
    {},
  );
  const delivery = createSocialDelivery(
    {
      user: { id: BOT },
      rest: {
        get: async () => [],
        post: mock(async () => undefined).mockRejectedValue(error),
      },
    },
    CHANNEL,
    async () => Result.ok(),
    true,
    async () => true,
  );
  const publishing = delivery.publish({ id: "message-id", flags: 0 }, async () => Result.ok());
  if (code === RESTJSONErrorCodes.ThisMessageWasAlreadyCrossposted) {
    expect(await publishing).toEqual(Result.ok());
  } else {
    expect(await publishing).toMatchObject({ status: "error", error: { _tag: "Transient" } });
  }
});

test("an ambiguous reservation stays durable, even when a worker sees no corresponding send", async () => {
  const check = harness("ambiguous-save");
  expect(await check.run()).toMatchObject({ status: "error" });
  expect(check.state().pending[0]?.attemptedAt).toBe(NOW);
  expect(await check.run(NOW + 60_000)).toMatchObject({
    status: "error",
    error: { _tag: "RecoveryRequired" },
  });
  expect(check.operations).toEqual(["guard", "guard", "history"]);
});

test("a failed publication reservation prevents crossposting until history identifies the send", async () => {
  const check = harness("publish-save");
  expect(await check.run()).toMatchObject({ status: "error" });
  expect(check.operations).toEqual(["guard", "send", "guard"]);
  expect(check.state().pending[0]?.publishAttemptedAt).toBeUndefined();
  expect(await check.run(NOW + 60_000)).toEqual(Result.ok());
  expect(check.operations.slice(3)).toEqual(["guard", "history", "guard", "publish"]);
});

test.each(["publish-lease", "publish-rejected", "bad-receipt"] as const)(
  "uncertain publication after %s remains reserved until a matching receipt arrives",
  async (failure) => {
    const check = harness(failure);
    expect(await check.run()).toMatchObject({ status: "error" });
    expect(check.state().pending[0]).toMatchObject({ messageId: MESSAGE, publishAttemptedAt: NOW });
    expect(await check.run(NOW + 60_000)).toMatchObject({
      status: "error",
      error: { _tag: "RecoveryRequired" },
    });
    const message = check.messages[0];
    if (!message) return panic("expected one sent message");
    message.flags = MessageFlags.Crossposted;
    message.id = BOT;
    expect(await check.run(NOW + 180_000)).toMatchObject({
      status: "error",
      error: { _tag: "RecoveryRequired" },
    });
    message.id = MESSAGE;
    expect(await check.run(NOW + 420_000)).toEqual(Result.ok());
    expect(check.state().pending).toHaveLength(0);
    expect(check.operations.filter((step) => step === "send")).toHaveLength(1);
    expect(check.operations.filter((step) => step === "publish")).toHaveLength(
      Number(failure !== "publish-lease"),
    );
  },
);

test.each([
  "stale",
  "future",
  "forged",
  "wrong-room",
  "another-bot",
  "another-caption",
  "ambiguous",
] as const)("a %s history match cannot authorize a crosspost", async (fault) => {
  const check = harness("send-response");
  await check.run();
  const message = check.messages[0];
  if (!message) return panic("expected a pending post");
  switch (fault) {
    case "stale":
      message.timestamp = new Date(NOW - 60_000).toISOString();
      break;
    case "future":
      message.timestamp = new Date(NOW + 180_000).toISOString();
      break;
    case "forged":
      message.nonce = "a".repeat(25);
      break;
    case "wrong-room":
      message.channel_id = BOT;
      break;
    case "another-bot":
      message.author.id = CHANNEL;
      break;
    case "another-caption":
      message.embeds = [{ ...socialEmbed(source, post), description: "unrelated" }];
      break;
    case "ambiguous":
      check.messages.push({ ...message, id: BOT });
      break;
  }
  expect(await check.run(NOW + 60_000)).toMatchObject({
    status: "error",
    error: { _tag: "RecoveryRequired" },
  });
  expect(check.operations).toEqual(["guard", "send", "guard", "history"]);
  expect(check.state().pending).toHaveLength(1);
});

test("older reservations with no crosspost receipt require evidence, even on an apparent match", async () => {
  const check = harness("send-response");
  await check.run();
  const pending = check.state().pending[0];
  if (!pending) return panic("expected a reservation");
  delete pending.nonce;
  expect(await check.run(NOW + 60_000)).toMatchObject({
    status: "error",
    error: { _tag: "RecoveryRequired" },
  });
  expect(check.operations).not.toContain("publish");
});

test("an exhausted recovery budget leaves evidence queued and stops automatic history scans", async () => {
  const check = harness("send-response");
  await check.run();
  check.messages.length = 0;
  for (const minutes of [1, 3, 7, 15]) {
    expect(await check.run(NOW + minutes * 60_000)).toMatchObject({
      status: "error",
      error: { _tag: "RecoveryRequired" },
    });
  }
  expect(check.state().pending[0]?.recoveries).toBe(4);
  const before = [...check.operations];
  await check.run(NOW + 24 * 60 * 60_000);
  expect(check.operations).toEqual(before);
  expect(check.state().pending).toHaveLength(1);
  expect(check.operations.filter((step) => step === "history")).toHaveLength(4);
});
