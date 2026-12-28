import { expect, mock, test } from "bun:test";

import { RESTJSONErrorCodes } from "discord-api-types/v10";
import { DiscordAPIError } from "discord.js";

import { reactToPost } from "./post-reactions.ts";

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
