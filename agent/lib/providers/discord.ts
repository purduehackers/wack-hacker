/** @fileoverview Use Discord MCP schemas inside the same approval and receipt boundary as other providers. */
import type { ListToolsResult, MCPClient } from "@ai-sdk/mcp";
import { Result } from "better-result";
import { z, json as jsonType } from "zod";

import { guildId } from "../../../shared/access.ts";
import { discordId } from "../../../shared/discord-ids.ts";
import { discordCall, unconfirmed, withDiscord } from "../../../shared/discord-mcp.ts";
import type { Subject } from "../../../shared/wire.ts";
import type { Operation } from "./catalog.ts";
import { readMediaBody } from "./lib/discord/media.ts";
import { remote } from "./policy.ts";

const argumentsSchema = z.record(z.string(), jsonType());
type Args = z.output<typeof argumentsSchema>;
type Tool = ListToolsResult["tools"][number];
const channel = z.object({ id: discordId, guild_id: z.literal(guildId) });

/** Channel, webhook and invite endpoints accept global identifiers without a guild argument. */
async function inGuild(client: MCPClient, args: Args, signal: AbortSignal) {
  const call = (name: string, input: Args) => discordCall(client, name, input, signal);
  for (const field of ["channel_id", "thread_id", "webhook_channel_id", "parent_id"]) {
    const value = args[field];
    for (const id of Array.isArray(value) ? value : [value]) {
      if (id == undefined) continue;
      const result = await call("get_channel", { channel_id: id });
      if (Result.isError(result) || channel.safeParse(result.value.channel).data?.id !== id)
        return false;
    }
  }
  if (args.webhook_id) {
    const result = await call("list_guild_webhooks", { guild_id: guildId });
    if (
      Result.isError(result) ||
      !z
        .array(channel)
        .safeParse(result.value.webhooks)
        .data?.some((h) => h.id === args.webhook_id)
    )
      return false;
  }
  if (args.code) {
    const result = await call("list_invites", { guild_id: guildId });
    if (
      Result.isError(result) ||
      !z
        .array(z.object({ code: z.string() }))
        .safeParse(result.value.invites)
        .data?.some((i) => i.code === args.code)
    )
      return false;
  }
  return true;
}

// Keep binary payloads out of the model context and the approval card.
const imageUrl = z
  .url({
    protocol: /^https$/u,
    hostname:
      /^(?:cdn\.discordapp\.com|media\.discordapp\.net|[\w-]+\.public\.blob\.vercel-storage\.com)$/u,
  })
  .max(2048)
  .describe("Discord attachment or public Vercel Blob URL");
async function prepareImage(args: Args, key: string, signal: AbortSignal) {
  const url = imageUrl.safeParse(args[key]).data;
  if (!url) return false;
  const fetched = await Result.tryPromise({
    try: () => fetch(url, { signal, redirect: "error" }),
    catch: unconfirmed,
  });
  if (Result.isError(fetched)) return false;
  const response = fetched.value;
  const mime = response.headers.get("content-type")?.split(";")[0];
  if (
    !response.ok ||
    !mime ||
    ![
      "image/png",
      "image/apng",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "application/json",
    ].includes(mime)
  )
    return false;
  const file = key === "file";
  const bytes = await readMediaBody(response, file ? 524_288 : 8_388_608);
  if (Result.isError(bytes)) return false;
  const data = bytes.value.toString("base64");
  args[key] = file
    ? { name: "sticker." + mime.split("/")[1], content_type: mime, data }
    : "data:" + mime + ";base64," + data;
  return true;
}

async function invoke(client: MCPClient, name: string, args: Args, signal: AbortSignal) {
  if (!(await inGuild(client, args, signal))) return Result.err(unconfirmed());
  for (const field of ["image", "avatar", "icon", "file"]) {
    if (args[field] && !(await prepareImage(args, field, signal))) return Result.err(unconfirmed());
  }
  return discordCall(client, name, args, signal);
}

function register(
  catalog: Map<string, Operation>,
  { name, description, inputSchema, annotations }: Tool,
) {
  const key = "discord_" + name;
  const access = remote.get("discord__" + name)?.spec.access;
  if (!access || !description || (access.risk === "read") !== annotations?.readOnlyHint) return;
  const fields = z.record(z.string(), argumentsSchema).safeParse(inputSchema.properties).data;
  if (!fields) return;
  const required = z.array(z.string()).safeParse(inputSchema.required ?? []).data;
  if (!required) return;
  const shape: Record<string, z.ZodType> = {};
  for (const [field, value] of Object.entries(fields)) {
    // Wack manages role membership and channel settings without rewriting permission grants.
    if (field === "guild_id" || field === "permissions" || field === "permission_overwrites")
      continue;
    let schema = z.fromJSONSchema(value);
    if (["image", "avatar", "icon", "file"].includes(field))
      schema = required.includes(field) ? imageUrl : imageUrl.nullable();
    shape[field] = required.includes(field) ? schema : schema.optional();
  }
  const input = z.strictObject(shape);
  catalog.set(key, {
    key,
    name,
    domain: "discord",
    spec: {
      access,
      description,
      input,
      async execute(raw, ctx) {
        const args = argumentsSchema.safeParse(input.safeParse(raw).data).data;
        if (
          !args ||
          !discordDestination(
            {
              parent: String(ctx.session.auth.current?.attributes.channelId),
              thread: String(ctx.session.auth.current?.attributes.threadId),
            },
            args,
          )
        )
          return Result.err(unconfirmed());
        if (fields.guild_id) args.guild_id = guildId;
        return withDiscord(ctx.abortSignal, (client) =>
          invoke(client, name, args, ctx.abortSignal),
        );
      },
    },
  });
}

let discovery: ReturnType<typeof discover> | undefined;
function discover() {
  const signal = AbortSignal.timeout(8000);
  return withDiscord(signal, async (client) => {
    const { tools } = await client.listTools({ options: { signal } });
    const resolved = new Map<string, Operation>();
    for (const tool of tools) if (mediaTools.has(tool.name)) register(resolved, tool);
    return Result.ok(resolved);
  });
}

/** Cache schemas only. An approval may resume in a different worker. */
export async function discordOperations() {
  discovery ??= discover();
  const result = await discovery;
  if (Result.isError(result)) discovery = undefined;
  return result.unwrapOr(new Map<string, Operation>());
}

/** Check channel, webhook and invite ownership before calling the MCP. */
export async function inServer(input: Args, signal: AbortSignal) {
  if (
    !["channel_id", "thread_id", "webhook_channel_id", "parent_id", "webhook_id", "code"].some(
      (key) => input[key] !== undefined,
    )
  )
    return true;
  const result = await withDiscord(signal, async (client) =>
    Result.ok(await inGuild(client, input, signal)),
  );
  return result.unwrapOr(false);
}
export const mediaTools = new Set([
  "create_emoji",
  "create_sticker",
  "create_event",
  "edit_event",
  "create_role",
  "edit_role",
  "create_webhook",
  "edit_webhook",
  "update_guild",
]);

/** Topic and announcement changes use the gateway's compare-and-set and nonce handling. */
export function discordDestination(scope: Pick<Subject, "parent" | "thread">, input: Args) {
  if (Object.hasOwn(input, "topic")) return false;
  return ["channel_id", "thread_id", "webhook_channel_id", "parent_id"].every((key) => {
    const id = input[key];
    return id === undefined || id === scope.parent || id === scope.thread;
  });
}
