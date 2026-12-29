import { expect, mock } from "bun:test";
import { createHash } from "node:crypto";

import type { ConversationStore } from "@repo/shared/conversations";
import type { RenderArtifact, RenderEmbed } from "@repo/shared/wire";
import { Result } from "better-result";
import { MessageFlags } from "discord.js";
import { z } from "zod";

import { createDiscordRest } from "./discord-rest.ts";
import { createRenderer, type RendererProjection } from "./renderer.ts";

export const ANCHOR = "1300000000000000100";
export const SOURCE = "1300000000000000002";
export const card: RenderEmbed = {
  title: "Wack Hacker",
  url: "https://commit.purduehackers.com/@rayhanadev",
  fields: [{ name: "Badge", value: "3/10 days", inline: true }],
};
const chartBytes = Buffer.from("sample chart");

/** Give each chart its own attachment ID while keeping its bytes and digest consistent. */
export function chart(index: number): RenderArtifact {
  return {
    id: index.toString(16).padStart(32, "0"),
    filename: "chart.png",
    mediaType: "image/png",
    bytes: chartBytes.length,
    sha256: createHash("sha256").update(chartBytes).digest("hex"),
  };
}

const postSchema = z.union([
  z.object({ content: z.string(), nonce: z.string() }),
  z.object({
    flags: z.literal(MessageFlags.IsComponentsV2),
    components: z.array(z.object({ type: z.number() })).min(1),
    nonce: z.string(),
    content: z.undefined().optional(),
  }),
]);
const patchSchema = z.object({
  content: z.string().optional(),
  attachments: z.array(z.object({ id: z.string(), filename: z.string() })).optional(),
});

/** Discord replaces the attachment list on PATCH only when the request includes that field. */
export function fixture(
  latestClaim: () => ReturnType<ConversationStore["hitl"]["latest"]> = async () =>
    Result.ok(undefined),
) {
  const writes: Array<{ readonly method: string; readonly body: unknown; readonly id: string }> =
    [];
  const messages = new Map<string, string>();
  const nonces: string[] = [];
  let attachments: Array<{ id: string; filename: string }> = [];
  const files = new Map<string, Uint8Array>();
  const upload = mock(async () => undefined);
  const beforeRead = mock(async () => undefined);
  const beforePatch = mock(async () => undefined);
  const afterPost = mock(async () => undefined);
  const posted = new Map<string, string>();
  const rest: Parameters<typeof createDiscordRest>[0] = {
    get: async () => {
      await beforeRead();
      return { attachments };
    },
    delete: async (route) => {
      messages.delete(route.split("/").at(-1) ?? "");
    },
    post: async (_endpoint, options) => {
      const parsed = postSchema.safeParse(options?.body);
      if (!parsed.success) return expect.unreachable(parsed.error);
      const { content = "", nonce } = parsed.data;
      nonces.push(nonce);
      const prior = posted.get(nonce);
      if (prior !== undefined) return { id: prior, content: messages.get(prior) ?? "" };
      const id = `1300000000000000${100 + posted.size}`;
      writes.push({ method: "post", body: options?.body, id });
      posted.set(nonce, id);
      messages.set(id, content);
      await afterPost();
      return { id, content };
    },
    patch: async (route, options) => {
      await beforePatch();
      const id = route.split("/").at(-1) ?? "";
      writes.push({ method: "patch", body: options?.body, id });
      const parsed = patchSchema.safeParse(options?.body);
      if (!parsed.success) return expect.unreachable(parsed.error);
      const { content, attachments: desired } = parsed.data;
      if (options?.files?.length) await upload();
      if (content !== undefined) messages.set(id, content);
      if (desired) {
        expect(messages.has(id)).toBe(true);
        for (const file of options?.files ?? []) {
          if (!(file.data instanceof Uint8Array))
            return expect.unreachable("Expected binary attachment");
          files.set(file.name, file.data);
        }
        attachments = desired.map(({ filename }, i) => ({
          filename,
          id: `1300000000000000${200 + i}`,
        }));
      }
      return { attachments };
    },
  };
  const state: RendererProjection = { overflow: [] };
  const deps = {
    rest: createDiscordRest(rest),
    latestClaim,
    channelId: "1300000000000000001",
    sourceMessageId: SOURCE,
    loadArtifact: mock(async () => Result.ok(chartBytes)),
    checkpoint: async () => true,
    verifyLease: async () => true,
  };
  return {
    rest: deps.rest,
    channelId: deps.channelId,
    renderer: createRenderer(deps, state),
    restart: () => createRenderer(deps, structuredClone(state)),
    state,
    writes,
    messages,
    nonces,
    beforeRead,
    beforePatch,
    afterPost,
    files,
    upload,
    loadArtifact: deps.loadArtifact,
    filenames: () => attachments.map((file) => file.filename),
  };
}
