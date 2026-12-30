import { expect, mock, test } from "bun:test";

import { RESTJSONErrorCodes } from "discord-api-types/v10";
import { DiscordAPIError } from "discord.js";

import { reactToPost } from "../../events/post-reactions.ts";

function target() {
  const sent: string[] = [];
  return { id: "1", sent, react: async (emoji: string) => sent.push(emoji) };
}

test("keeps ranked picks and fills only empty slots with distinct celebrations", async () => {
  for (const kind of ["ship", "checkpoint"] as const) {
    for (const picks of [[], ["🔥"], ["🚀", "🎉"], ["🧶", "🧣", "🛠️"]]) {
      const message = target();
      const added = await reactToPost(message, kind, async () => picks);
      expect(added.unwrap()).toEqual(message.sent);
      expect(added.unwrap().slice(0, picks.length)).toEqual(picks);
      expect(added.unwrap()).toHaveLength(3);
      expect(new Set(added.unwrap()).size).toBe(3);
    }
  }
});

test("a failed model still leaves three reactions", async () => {
  const message = target();
  await reactToPost(
    message,
    "checkpoint",
    mock(async () => []).mockRejectedValue(new Error("timeout")),
  );
  expect(message.sent).toEqual(["🔥", "👏", "✨"]);
});

test("a handoff during scoring prevents the former writer's first reaction", async () => {
  const message = target();
  let current = true;
  const added = await reactToPost(
    message,
    "ship",
    async () => {
      current = false;
      return ["🎨"];
    },
    async () => current,
  );
  expect(added.isErr()).toBe(true);
  expect(message.sent).toEqual([]);
});

test("a lost lease stops additional reactions even when the first one was accepted", async () => {
  const message = target();
  const renew = mock(async () => false).mockResolvedValueOnce(true);
  const added = await reactToPost(message, "ship", async () => ["🎨"], renew);
  expect(added.isErr()).toBe(true);
  expect(message.sent).toEqual(["🎨"]);
  expect(renew).toHaveBeenCalledTimes(2);
});

test("a failed lease check prevents a retry after an ambiguous write", async () => {
  const message = target();
  const react = mock(message.react).mockRejectedValueOnce(new Error("lost acknowledgement"));
  const renew = mock(async () => true)
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(new Error("Redis unavailable"));
  const added = await reactToPost({ id: message.id, react }, "ship", async () => [], renew);
  expect(added.isErr()).toBe(true);
  expect(react).toHaveBeenCalledTimes(1);
  expect(renew).toHaveBeenCalledTimes(2);
});

test("a second lost acknowledgement cannot produce an extra fallback emoji", async () => {
  const message = target();
  const react = mock(message.react).mockRejectedValue(new Error("unknown delivery"));
  const renew = mock(async () => true);
  const added = await reactToPost({ id: message.id, react }, "ship", async () => ["🎨"], renew);
  expect(added.isErr()).toBe(true);
  expect(react.mock.calls).toEqual([["🎨"], ["🎨"]]);
  expect(renew).toHaveBeenCalledTimes(2);
});

test("a revoked Discord permission stops reactions immediately", async () => {
  const message = target();
  const code = RESTJSONErrorCodes.MissingPermissions;
  const react = mock(message.react).mockRejectedValueOnce(
    new DiscordAPIError(
      { code, message: "Missing permissions" },
      code,
      403,
      "PUT",
      "https://discord.com/api/v10/channels/1/messages/2/reactions",
      {},
    ),
  );
  const added = await reactToPost({ id: message.id, react }, "ship", async () => []);
  expect(added.isErr()).toBe(true);
  expect(react).toHaveBeenCalledTimes(1);
});

test("replaces unknown emoji and retries an ambiguous write with the same emoji", async () => {
  const message = target();
  const code = RESTJSONErrorCodes.UnknownEmoji;
  const react = mock(message.react)
    .mockRejectedValueOnce(
      new DiscordAPIError(
        { code, message: "Unknown Emoji" },
        code,
        400,
        "PUT",
        "https://discord.com/api/v10/channels/1/messages/2/reactions",
        {},
      ),
    )
    .mockRejectedValueOnce(new Error("network interrupted"));
  const added = await reactToPost({ id: message.id, react }, "ship", async () => [
    "🧶",
    "🧣",
    "🛠️",
  ]);
  expect(react.mock.calls.map(([emoji]) => emoji)).toEqual(["🧶", "🧣", "🧣", "🛠️", "🚀"]);
  expect(added.unwrap()).toEqual(["🧣", "🛠️", "🚀"]);
});
