import { expect, test } from "bun:test";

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
      expect(added).toEqual(message.sent);
      expect(added.slice(0, picks.length)).toEqual(picks);
      expect(added).toHaveLength(3);
      expect(new Set(added).size).toBe(3);
    }
  }
});

test("a failed model still leaves three reactions", async () => {
  const message = target();
  await reactToPost(message, "checkpoint", async () => {
    throw new Error("timeout");
  });
  expect(message.sent).toEqual(["🔥", "👏", "✨"]);
});

test("replaces unknown emoji and retries an ambiguous write with the same emoji", async () => {
  const message = target();
  const attempts: string[] = [];
  const code = RESTJSONErrorCodes.UnknownEmoji;
  const added = await reactToPost(
    {
      id: message.id,
      react: async (emoji) => {
        attempts.push(emoji);
        if (emoji === "🧶")
          throw new DiscordAPIError(
            { code, message: "Unknown Emoji" },
            code,
            400,
            "PUT",
            "https://discord.com/api/v10/channels/1/messages/2/reactions",
            {},
          );
        if (attempts.length === 2) throw new Error("network interrupted");
        return message.react(emoji);
      },
    },
    "ship",
    async () => ["🧶", "🧣", "🛠️"],
  );
  expect(attempts).toEqual(["🧶", "🧣", "🧣", "🛠️", "🚀"]);
  expect(added).toEqual(["🧣", "🛠️", "🚀"]);
});
