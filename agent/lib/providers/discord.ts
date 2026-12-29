/** @fileoverview Use Discord MCP schemas inside the same approval and receipt boundary as other providers. */
import type { ListToolsResult, MCPClient } from "@ai-sdk/mcp";
import { Result } from "better-result";
import { z, json as jsonType } from "zod";

import { guildId } from "../../../shared/access.ts";
import { discordId } from "../../../shared/discord-ids.ts";
import { discordCall, unconfirmed, withDiscord } from "../../../shared/discord-mcp.ts";
import type { Operation } from "./catalog.ts";
import { readMediaBody } from "./lib/discord/media.ts";
import type { DomainAccessDescriptor } from "./lib/policy/domain-tools.ts";

// The server owns schemas and descriptions. Wack owns who can use each operation.
export const discordPolicy = new Map<string, DomainAccessDescriptor>();
function allow(access: DomainAccessDescriptor, list: string) {
  for (const name of list.split(/\s+/u)) discordPolicy.set("discord__" + name, access);
}
allow(
  { risk: "read" },
  `fetch_messages get_audit_log get_auto_mod_rule get_channel get_guild_preview
get_member get_message get_server_info get_vanity_url list_auto_mod_rules list_channels list_emojis
list_events list_roles list_stickers list_threads list_archived_threads list_webhooks list_guild_webhooks
list_members search_members search_messages`,
);
allow({ risk: "read", minRole: "admin" }, "list_bans list_invites");
allow(
  { risk: "write" },
  `add_reaction create_channel create_emoji create_event create_role create_sticker
create_thread create_thread_from_message edit_channel edit_emoji edit_event edit_sticker edit_thread
pin_message set_nickname unpin_message`,
);
allow(
  { risk: "destructive" },
  `assign_role bulk_delete_messages create_auto_mod_rule create_webhook
crosspost_message delete_auto_mod_rule delete_channel delete_emoji delete_event delete_message delete_role
delete_sticker delete_thread delete_webhook edit_message edit_role edit_webhook follow_announcement_channel
remove_all_reactions remove_reaction remove_role send_message update_auto_mod_rule`,
);
allow(
  { risk: "destructive", minRole: "admin" },
  "clear_timeout create_invite delete_invite timeout_member unban_member update_guild",
);
allow({ risk: "destructive", minRole: "admin", confirm: "second-party" }, "ban_member kick_member");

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
  if (name === "get_channel") {
    const output = await discordCall(client, name, args, signal);
    if (
      Result.isError(output) ||
      channel.safeParse(output.value.channel).data?.id !== args.channel_id
    )
      return Result.err(unconfirmed());
    return output;
  }
  if (!(await inGuild(client, args, signal))) return Result.err(unconfirmed());
  for (const field of ["image", "avatar", "icon", "file"]) {
    if (args[field] && !(await prepareImage(args, field, signal))) return Result.err(unconfirmed());
  }
  if (!Array.isArray(args.user_id)) return discordCall(client, name, args, signal);

  // MCP changes one membership per call. Stop at the first unconfirmed write.
  const members = new Set(args.user_id);
  for (const id of members) {
    const result = await discordCall(client, name, { ...args, user_id: id }, signal);
    if (Result.isError(result) || !z.literal(true).safeParse(result.value.success).success)
      return Result.err(unconfirmed());
  }
  return Result.ok({ success: true, members: members.size });
}

function register(
  catalog: Map<string, Operation>,
  { name, description, inputSchema, annotations }: Tool,
) {
  const key = "discord__" + name;
  const access = discordPolicy.get(key);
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
    if (field === "user_id" && (name === "assign_role" || name === "remove_role"))
      schema = z.union([discordId, z.array(discordId).min(1).max(500)]);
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
    for (const tool of tools) register(resolved, tool);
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
