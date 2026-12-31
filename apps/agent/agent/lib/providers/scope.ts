/** @fileoverview Enforce organization boundaries that a provider's schema alone cannot express. */

import { assertAccountScope } from "@wack/buffer/client.ts";
import { discordSnapshot } from "@wack/discord/members.ts";
import { Result } from "better-result";
import { z, json as jsonType } from "zod";

import { discordAuth, discordRead, guildId } from "../../../lib/access.ts";
import { discordHistory, historyAccess } from "../../../lib/history.ts";
import { mcpFailure } from "../../../lib/mcp.ts";
import { allowedRole, discordId } from "../../../lib/policy.ts";
import type { Subject } from "../../../lib/wire.ts";
import type { OperationInfo } from "./catalog.ts";
import { inServer } from "./discord.ts";
import { projectProviderOutput } from "./lib/policy/provider-redaction.ts";
import { isString } from "./lib/serialization.ts";
import { blast } from "./policy.ts";
import { TEAM } from "./vercel/constants.ts";
import {
  serializeEnvMetadata,
  serializeProjects,
  serializeTokenMetadata,
} from "./vercel/redaction.ts";

type Input = Record<string, z.JSONType>;
const object = z.record(z.string(), jsonType());
function github(name: string, input: Input) {
  const org = process.env.GITHUB_ORG;
  if (
    !org ||
    ["owner", "organization", "item_owner"].some((k) => input[k] !== undefined && input[k] !== org)
  )
    return false;
  if (name === "create_repository") return input.organization === org;
  if (name.startsWith("search_")) {
    const query = z.string().safeParse(input.query).data;
    if (!query || /\bOR\b/iu.test(query)) return false;
    const filters = query.split(/\s+/u).filter((term) => /^(?:repo|org|user):/iu.test(term));
    return (
      filters.length === 1 &&
      (filters[0] === "org:" + org || !!filters[0]?.startsWith("repo:" + org + "/"))
    );
  }
  if (
    name === "projects_write" &&
    input.method !== "add_project_item" &&
    input.method !== "update_project_item" &&
    input.method !== "delete_project_item"
  )
    return false;
  if (name.startsWith("projects_") && input.owner_type !== "org") return false;
  return input.owner === org;
}
const cloudRequest = z.strictObject({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().regex(/^\/(?:accounts|zones)(?:\/[a-zA-Z0-9_-]+)*$/u),
  body: jsonType().optional(),
  query: object.optional(),
});
/** Read the declared request without evaluating provider code. */
export function cloudAction(input: unknown) {
  const code = z.object({ code: z.string() }).safeParse(input).data?.code ?? "";
  const source = /^async\s*\(\s*\)\s*=>\s*cloudflare\.request\((\{[\s\S]*\})\)\s*$/u.exec(
    code,
  )?.[1];
  const parsed = Result.try((): unknown =>
    JSON.parse(source && !source.includes("__proto__") ? source : "null"),
  );
  return cloudRequest.safeParse(parsed.unwrapOr(undefined)).data;
}

/** The sending endpoint uses the same draft review as Resend. */
export function sendsCloudMail(call: ReturnType<typeof cloudAction>) {
  return call?.method === "POST" && call.path.endsWith("/email/sending/send");
}

/** Code Mode must describe exactly one reviewable API request. Never evaluate JS locally. */
function cloudflare(name: string, input: Input) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (input.account_id !== undefined && input.account_id !== account) return false;
  if (name !== "execute") return true;
  if (!account) return false;
  const call = cloudAction(input);
  if (!call || (call.query?.["account.id"] !== undefined && call.query["account.id"] !== account))
    return false;
  const [, group, id, api] = call.path.split("/");
  if (group === "accounts") return id === account && api === "email";
  return id === undefined
    ? call.method === "GET"
    : api === undefined
      ? call.method === "GET"
      : api === "dns_records" || api === "email" || api === "email_security";
}
const unspecific = new Set([
  "search_vercel_documentation",
  "git_namespaces",
  "list_teams",
  "get_auth_user",
]);
function credentialField(input: z.JSONType): boolean {
  if (Array.isArray(input)) return input.some(credentialField);
  return (
    input instanceof Object &&
    Object.entries(input).some(([k, v]) => internal.test(k) || credentialField(v))
  );
}
const internal =
  /^(?:password|apiKey|apiKeyIndex|enableAPIKey|salt|hash|resetPasswordToken|resetPasswordExpiration|sessions|lockUntil|loginAttempts|filePath|overrideLock|overwriteExistingFiles)$/iu;
async function discordScope(op: OperationInfo, input: Input, scope: Subject, signal: AbortSignal) {
  const { name } = op;
  if (input.guild_id !== undefined && input.guild_id !== guildId) return false;
  if (
    (name === "edit_role" || name === "delete_role") &&
    (!isString(input.role_id) || !allowedRole(input.role_id))
  )
    return false;
  if (name === "list_archived_threads" && input.visibility && input.visibility !== "public")
    return false;
  if (
    discordHistory.has(op.key) ||
    (op.spec.access.risk === "read" && input.channel_id !== undefined)
  ) {
    if (name === "search_messages" && input.channel_id === undefined)
      return input.guild_id === guildId;
    const rooms = z.array(discordId).min(1).max(25).safeParse([input.channel_id].flat()).data;
    if (!rooms) return false;
    const snapshot = discordSnapshot(discordRead);
    const allowed = await Promise.all(
      rooms.map((channel) => historyAccess(discordAuth(scope), channel, snapshot)),
    );
    return allowed.every(Boolean) && !signal.aborted;
  }
  return (
    !Object.hasOwn(input, "permissions") &&
    !Object.hasOwn(input, "permission_overwrites") &&
    inServer(input, signal, scope)
  );
}

/** Retain the originating Discord destination and provider account at dispatch. */
export async function validScope(
  op: OperationInfo,
  input: Input,
  scope: Subject,
  signal: AbortSignal,
) {
  if (signal.aborted) return false;
  const { domain, name } = op;
  switch (domain) {
    case "discord":
      return discordScope(op, input, scope, signal);
    case "github":
      return github(name, input);
    case "cloudflare":
      return cloudflare(name, input);
    case "vercel":
      return (
        (unspecific.has(name) || input.teamId === TEAM.teamId) &&
        (!input.slug || input.slug === TEAM.slug) &&
        !input.decrypt
      );
    case "buffer": {
      const scope = await assertAccountScope(signal);
      return (
        Result.isOk(scope) &&
        (input.organizationId === undefined ||
          (isString(input.organizationId) && scope.value.includes(input.organizationId)))
      );
    }
    case "resend":
      if (name === "send-email" || blast(op, input))
        return !!(input.subject && (input.text || input.html));
      return true;
    case "cms": {
      const email = object.safeParse(input.data).data ?? input;
      if (
        name.endsWith("Emails") &&
        blast(op, input) &&
        !(email.event && email.subject && email.body)
      )
        return false;
      return (
        !credentialField(input) &&
        (!/^(?:update|delete)/u.test(name) || (!!input.id && input.where === undefined))
      );
    }
    default:
      return true;
  }
}

const negative = z.union([
  z.object({ success: z.literal(false) }),
  z.object({ ok: z.literal(false) }),
  z.object({ sent: z.literal(false) }),
]);
function cmsText(value: string) {
  const invalid = Result.err(mcpFailure("cms"));
  if (
    !/^(?:Collection: |Resource from collection |(?:Resource created|Document (?:deleted|updated)) successfully )/u.test(
      value,
    )
  )
    return invalid;
  const json = /\x60{3}json\s+([\s\S]*?)\s*\x60{3}/u.exec(value)?.[1];
  if (!json)
    return /"(?:apiKey|password|salt|hash|sessions|resetPasswordToken)"/iu.test(value)
      ? invalid
      : Result.ok(value);
  const data = Result.try((): unknown => JSON.parse(json));
  return Result.isError(data) ? invalid : Result.ok(projectProviderOutput(data.value, "cms"));
}
/** Eve unwraps MCP content before projection. Reject provider errors inside successful HTTP replies. */
export function providerOutput(
  { domain, name }: Pick<OperationInfo, "domain" | "name">,
  output: unknown,
) {
  const parsed = jsonType().safeParse(output);
  const invalid = Result.err(mcpFailure(domain));
  if (!parsed.success || parsed.data == undefined) return invalid;
  let value = parsed.data;
  const body = object.safeParse(value).data;
  if (
    body?.error ||
    body?.isError ||
    body?.object === "error" ||
    negative.safeParse(value).success ||
    (isString(value) && !value.trim())
  )
    return invalid;
  if (domain === "vercel") {
    const result = body?.result;
    if (result == undefined || object.safeParse(result).data?.error) return invalid;
    if (name.includes("project_env")) value = serializeEnvMetadata(result);
    else if (name.includes("global_config_token") || name === "create_sdk_key")
      value = serializeTokenMetadata(result);
    else value = result;
  }
  if (domain === "cms" && isString(value)) return cmsText(value);
  const safe = projectProviderOutput(value, domain === "cms" ? domain : name);
  return Result.ok(
    domain === "vercel" && (name === "get_project" || name === "list_projects")
      ? serializeProjects(safe)
      : safe,
  );
}
