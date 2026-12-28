import { describe, expect, test } from "bun:test";

import { Result } from "@repo/shared/result";
import type { RenderEmbed } from "@repo/shared/wire";
import { ComponentType, MessageFlags } from "discord.js";
import { z } from "zod";

import { createDiscordRest } from "./discord-rest.ts";
import { createRenderer } from "./renderer.ts";
import type { RendererProjection } from "./renderer.ts";

const ANCHOR = "1300000000000000100";
const card: RenderEmbed = {
  title: "Wack Hacker",
  url: "https://commit.purduehackers.com/@rayhanadev",
  fields: [{ name: "Badge", value: "3/10 days", inline: true }],
};

function fixture() {
  const writes: Array<{ readonly method: string; readonly body: unknown }> = [];
  const rest: Parameters<typeof createDiscordRest>[0] = {
    get: async () => ({}),
    delete: async () => undefined,
    post: async (_route, options) => {
      writes.push({ method: "post", body: options?.body });
      const { content } = z.object({ content: z.string().default("") }).parse(options?.body);
      return { id: ANCHOR, content };
    },
    patch: async (_route, options) => {
      writes.push({ method: "patch", body: options?.body });
      return {};
    },
  };
  const state: RendererProjection = { overflow: [] };
  const renderer = createRenderer(
    {
      rest: createDiscordRest(rest),
      latestClaim: async () => undefined,
      channelId: "1300000000000000001",
      sourceMessageId: "1300000000000000002",
      checkpoint: async () => true,
      verifyLease: async () => true,
    },
    state,
  );
  return { renderer, state, writes };
}

const final = (embeds?: readonly RenderEmbed[]) => ({
  text: "Here's the card.",
  terminal: true,
  ...(embeds === undefined ? {} : { embeds }),
});

describe("agent reply embeds", () => {
  test("the final reply carries its embeds and a replay does not rewrite them", async () => {
    const { renderer, state, writes } = fixture();
    expect(Result.isOk(await renderer.write(final([card])))).toBe(true);
    expect(writes.map((write) => write.method)).toEqual(["post", "patch"]);
    expect(writes[1]?.body).toEqual({ embeds: [card] });
    expect(state.embedMessageId).toBe(ANCHOR);

    expect(Result.isOk(await renderer.write(final([card])))).toBe(true);
    expect(writes).toHaveLength(2);
  });

  test("embeds that are withdrawn come off the reply, and a reply without any is left alone", async () => {
    const { renderer, writes } = fixture();
    await renderer.write(final([card]));
    await renderer.write(final());
    expect(writes.at(-1)?.body).toEqual({ embeds: [] });

    const plain = fixture();
    await plain.renderer.write(final());
    expect(plain.writes.map((write) => write.method)).toEqual(["post"]);
  });
});

test("no draft posts, then a V2 card, then a closed receipt without a content field", async () => {
  const { renderer, writes } = fixture();
  await renderer.write({ terminal: false, text: "draft" });
  expect(writes).toHaveLength(0);
  await renderer.write({
    terminal: false,
    text: "draft",
    hitlKey: "approval:test",
    components: [
      {
        type: ComponentType.Container,
        components: [{ type: ComponentType.TextDisplay, content: "Approval" }],
      },
    ],
  });
  expect(writes[0]?.body).toMatchObject({
    flags: MessageFlags.IsComponentsV2,
    allowed_mentions: { parse: [], users: [] },
  });
  expect(writes[0]?.body).not.toHaveProperty("content");
  await renderer.write({ terminal: true, text: "" });
  expect(writes.at(-1)?.body).toEqual({
    components: [
      {
        type: ComponentType.Container,
        components: [{ type: ComponentType.TextDisplay, content: "Approval closed" }],
      },
    ],
    allowed_mentions: { parse: [] },
  });
});
