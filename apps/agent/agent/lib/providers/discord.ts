/** @fileoverview Use Discord MCP schemas inside the same approval and receipt boundary as other providers. */

import type { ListToolsResult, MCPClient } from "@ai-sdk/mcp";
import { discordId } from "@wack/discord/ids.ts";
import { Result } from "better-result";
import { z, json as jsonType } from "zod";

import { guildId } from "../../../lib/access.ts";
import { discordCall, unconfirmed, withDiscord } from "../../../lib/discord-mcp.ts";
import type { Subject } from "../../../lib/wire.ts";
import type { Operation } from "./catalog.ts";
import { readMediaBody } from "./lib/discord/media.ts";
import { remote } from "./policy.ts";

const argumentsSchema = z.record(z.string(), jsonType());
type Args = z.output<typeof argumentsSchema>;
type Tool = ListToolsResult["tools"][number];
type Destination = Pick<Subject, "parent" | "thread"> & { organizer?: boolean };
const channel = z.object({ id: discordId, guild_id: z.literal(guildId) });
const webhook = channel.extend({ channel_id: discordId.nullable() });
const invite = z.object({ code: z.string(), channel: z.object({ id: discordId }).nullable() });

const targets = [
  "channel_id",
  "thread_id",
  "webhook_channel_id",
  "parent_id",
  "afk_channel_id",
  "system_channel_id",
  "rules_channel_id",
  "public_updates_channel_id",
  "exempt_channels",
];
function matches(scope: Destination, channelId: unknown) {
  return (
    channelId === scope.parent ||
    channelId === scope.thread ||
    (!!scope.organizer && discordId.safeParse(channelId).success)
  );
}

/** Channel, webhook and invite endpoints accept global identifiers without a guild argument. */
async function inGuild(client: MCPClient, args: Args, signal: AbortSignal, scope: Destination) {
  if (!discordDestination(scope, args)) return false;
  const call = (name: string, input: Args) => discordCall(client, name, input, signal);
  for (const field of targets) {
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
        .array(webhook)
        .safeParse(result.value.webhooks)
        .data?.some((h) => h.id === args.webhook_id && matches(scope, h.channel_id))
    )
      return false;
  }
  if (args.code) {
    const result = await call("list_invites", { guild_id: guildId });
    if (
      Result.isError(result) ||
      !z
        .array(invite)
        .safeParse(result.value.invites)
        .data?.some((i) => i.code === args.code && matches(scope, i.channel?.id))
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

async function invoke(
  client: MCPClient,
  name: string,
  args: Args,
  signal: AbortSignal,
  scope: Destination,
) {
  if (!(await inGuild(client, args, signal, scope))) return Result.err(unconfirmed());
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
        if (!args) return Result.err(unconfirmed());
        const scope = {
          organizer: ctx.session.auth.current?.attributes.organizer === "true",
          parent: String(ctx.session.auth.current?.attributes.channelId),
          thread: String(ctx.session.auth.current?.attributes.threadId),
        };
        if (fields.guild_id) args.guild_id = guildId;
        return withDiscord(ctx.abortSignal, (client) =>
          invoke(client, name, args, ctx.abortSignal, scope),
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
export async function inServer(input: Args, signal: AbortSignal, scope: Destination) {
  if (![...targets, "webhook_id", "code"].some((key) => input[key] !== undefined))
    return discordDestination(scope, input);
  const result = await withDiscord(signal, async (client) =>
    Result.ok(await inGuild(client, input, signal, scope)),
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
export function discordDestination(scope: Destination, input: Args) {
  if (Object.hasOwn(input, "topic")) return false;
  if (
    Array.isArray(input.actions) &&
    !input.actions.every((action) => {
      const metadata = argumentsSchema.safeParse(action).data?.metadata;
      const id = argumentsSchema.safeParse(metadata).data?.channel_id;
      return id === undefined || id === scope.parent || id === scope.thread;
    })
  )
    return false;
  return targets.every((key) => {
    const id = input[key];
    return (
      id === undefined ||
      (Array.isArray(id) ? id.every((value) => matches(scope, value)) : matches(scope, id))
    );
  });
}

/** A guild-wide list can contain private channels even when its request has no channel argument. */
export function visibleDiscord(scope: Destination, output: unknown) {
  const body = argumentsSchema.safeParse(output).data;
  if (!body) return Result.err(unconfirmed());
  const local = (item: unknown) => {
    const entry = argumentsSchema.safeParse(item).data;
    return (
      entry && (matches(scope, entry.id) || (entry.type === 11 && entry.parent_id === scope.parent))
    );
  };
  const message = (item: unknown) =>
    matches(scope, argumentsSchema.safeParse(item).data?.channel_id);
  const localRule = (row: unknown) => {
    const rule = argumentsSchema.safeParse(row).data;
    return rule && discordDestination(scope, rule);
  };
  if (body.rule && !localRule(body.rule)) return Result.err(unconfirmed());
  if (Array.isArray(body.rules)) body.rules = body.rules.filter(localRule);
  if (Array.isArray(body.events))
    body.events = body.events.filter((row) => {
      const event = argumentsSchema.safeParse(row).data;
      return event && (event.channel_id == undefined || matches(scope, event.channel_id));
    });
  if (body.message && !message(body.message)) return Result.err(unconfirmed());
  if (Array.isArray(body.messages) && !body.messages.flat().every(message))
    return Result.err(unconfirmed());
  if (Array.isArray(body.channels)) body.channels = body.channels.filter(local);
  if (Array.isArray(body.threads)) {
    body.threads = body.threads.filter(local);
    delete body.members;
  }
  if (Array.isArray(body.webhooks)) body.webhooks = body.webhooks.filter(message);
  if (Array.isArray(body.invites))
    body.invites = body.invites.filter((item) =>
      local(argumentsSchema.safeParse(item).data?.channel),
    );
  if (Array.isArray(body.audit_log_entries)) {
    body.audit_log_entries = body.audit_log_entries.filter((item) =>
      matches(scope, argumentsSchema.safeParse(item).data?.target_id),
    );
    delete body.users;
  }
  return Result.ok(body);
}
