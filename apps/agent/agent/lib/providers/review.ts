/** @fileoverview Describe the validated change on the approval card without exposing provider credentials. */

import { DISCORD_GUILD_ID } from "@wack/discord/constants.ts";
import { Result, TaggedError } from "better-result";
import { z, json as jsonType } from "zod";

import { discordId } from "../../../lib/policy.ts";
import type { OperationInfo } from "./catalog.ts";
import { redactProviderSecrets } from "./lib/policy/provider-redaction.ts";
import { cloudAction, sendsCloudMail } from "./scope.ts";

class DraftUnavailable extends TaggedError("DraftUnavailable") {}

const broadcast = z.object({
  id: z.string(),
  status: z.string(),
  subject: z.string().min(1),
  from: z.string().min(1),
  segment_id: z.string().nullish(),
  audience_id: z.string().nullish(),
  topic_id: z.string().nullish(),
  reply_to: z.union([z.string(), z.array(z.string())]).nullish(),
  preview_text: z.string().nullish(),
  text: z.string().nullish(),
  html: z.string().nullish(),
});

/** A dashboard link supplies only an ID. The API host stays fixed. */
const broadcastId = z
  .string()
  .transform((value) => {
    const url = URL.parse(value);
    return url?.origin === "https://resend.com" && url.pathname.startsWith("/broadcasts/")
      ? url.pathname.slice("/broadcasts/".length)
      : value;
  })
  .pipe(z.uuid());

type Read = (url: string, init: RequestInit) => Promise<Response>;

async function resend(path: string, read: Read = fetch) {
  const token = process.env.RESEND_API_KEY;
  if (!token) return Result.err(new DraftUnavailable());
  return Result.tryPromise({
    try: async (): Promise<unknown> => {
      const response = await read("https://api.resend.com/" + path, {
        headers: { Authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      return response.ok && response.json();
    },
    catch: () => new DraftUnavailable(),
  });
}

/** Resend sends a saved broadcast by ID. Bind the displayed draft to the same fingerprint at dispatch. */
export async function reviewPayload(
  op: Pick<OperationInfo, "key">,
  input: z.JSONType,
  { read = fetch, recovery = false }: { read?: Read; recovery?: boolean } = {},
) {
  if (op.key !== "resend__send-broadcast") return Result.ok(input);
  const args = z.record(z.string(), jsonType()).safeParse(input).data;
  const id = broadcastId.safeParse(args?.broadcastId ?? args?.broadcast_id ?? args?.id).data;
  if (!args || !id) return Result.err(new DraftUnavailable());
  const result = await resend("broadcasts/" + id, read);
  if (result.isErr()) return Result.err(result.error);
  const parsed = broadcast.safeParse(result.value);
  if (!parsed.success) return Result.err(new DraftUnavailable());
  const { status, ...draft } = parsed.data;
  if (
    (!recovery && status !== "draft") ||
    draft.id !== id ||
    !(draft.text || draft.html) ||
    !(draft.segment_id || draft.audience_id)
  )
    return Result.err(new DraftUnavailable());
  const payload = jsonType().safeParse({ ...args, draft });
  return payload.success ? Result.ok(payload.data) : Result.err(new DraftUnavailable());
}

/** A segment label is display text. The action record always binds the original segment ID. */
export async function broadcastPreview(input: z.JSONType) {
  if (!z.util.isObject(input) || !z.util.isObject(input.draft)) return input;
  const draft = input.draft;
  const id = z.uuid().safeParse(draft.segment_id ?? draft.audience_id).data;
  if (!id) return input;
  const result = await resend("segments/" + id);
  if (result.isErr()) return input;
  const segment = z
    .object({ id: z.literal(id), name: z.string().trim().min(1) })
    .safeParse(result.value);
  return segment.success
    ? { ...input, draft: { ...draft, to: segment.data.name + " (" + id + ")" } }
    : input;
}

const names = new Map(
  Object.entries({
    github: "GitHub",
    cms: "the CMS",
    "commit-overflow": "Commit Overflow",
    cloudflare: "Cloudflare",
  }),
);

function words(name: string) {
  return name
    .replace(/^API-/u, "")
    .replaceAll(/([a-z])([A-Z])/gu, "$1 $2")
    .replaceAll(/[_-]/gu, " ")
    .toLowerCase();
}

function capitalize(text: string) {
  return text.replace(/^[a-z]/u, (first) => first.toUpperCase());
}

/** Keep message bodies intact and show nested edits with their field names. */
function change(value: z.JSONType): string {
  if (Array.isArray(value)) return value.map(change).join(", ") || "(empty)";
  if (z.util.isObject(value))
    return Object.entries(value)
      .map(([key, item]) => {
        const content = change(item);
        return ["body", "data", "content", "text", "description", "destination"].includes(key)
          ? content
          : capitalize(words(key)) + " · " + content;
      })
      .join("\n");
  return String(value ?? "(clear)") || "(empty)";
}

function discordHeading(fields: Record<string, z.JSONType>, operation: string, item: string) {
  const channel = discordId.safeParse(fields.channel_id).data;
  if (channel) delete fields.channel_id;
  const location = channel ? "<#" + channel + ">" : "Discord";
  const message = channel && discordId.safeParse(fields.message_id).data;
  if (message && /^(edit|delete|pin|unpin) message$/u.test(operation)) {
    const link = "https://discord.com/channels/" + DISCORD_GUILD_ID + "/" + channel + "/" + message;
    delete fields.message_id;
    return (
      capitalize(operation.replace("message", "[this message](" + link + ")")) +
      item +
      " in " +
      location
    );
  }

  return capitalize(operation) + item + " in " + location;
}

function heading(
  op: Pick<OperationInfo, "domain" | "name">,
  fields: Record<string, z.JSONType>,
  label: string | undefined,
) {
  const provider = names.get(op.domain) ?? capitalize(op.domain);
  const item = label ? " **" + label.replaceAll("_", "\\_") + "**" : "";

  const operation = words(op.name).replace(/ project env$/u, " project environment variable");

  if (op.domain === "discord") return discordHeading(fields, operation, item);
  if (op.domain === "cms" && item && /^(create|update|delete)(Events|Emails)$/u.test(op.name))
    return capitalize(operation.split(" ")[0] ?? "") + item + " in the CMS";

  if (op.domain === "phack")
    return label ? "Create **phack.rs/" + label + "**" : "Create a phack.rs link";
  if (op.domain === "badges") return "Submit this badge for review";
  if (op.domain === "media") return "Make this file public";
  if (op.name === "hack_night") {
    const start = fields.action === "start";
    delete fields.action;
    return start ? "Start Hack Night" + item : "Reset Hack Night";
  }
  if (op.name === "image_drop")
    return item ? "Open an image drop for" + item : "Open an image drop";
  if (op.domain === "cloudflare")
    return fields.method === "DELETE" ? "Delete this Cloudflare resource" : "Update Cloudflare";
  return capitalize(operation) + item + " in " + provider;
}

const mailMetadata = new Set([
  "id",
  "broadcastId",
  "broadcast_id",
  "context",
  "llm_model",
  "conversation_id",
  "idempotencyKey",
]);
function mailPreview(fields: Record<string, z.JSONType>, broadcast: boolean) {
  const { draft, ...options } = fields;
  const mail = broadcast && z.util.isObject(draft) ? { ...options, ...draft } : fields;
  const { text, html, to, segment_id, audience_id, from, subject, ...rest } = mail;
  const envelope = { to: to ?? segment_id ?? audience_id, from, subject, ...rest };
  const visible: Record<string, z.JSONType> = {};
  for (const [key, value] of Object.entries(envelope)) {
    if (mailMetadata.has(key) || value == undefined || (Array.isArray(value) && !value.length))
      continue;
    visible[key] = value;
  }
  const title = broadcast ? "Send this broadcast draft" : "Send this email draft";
  return [title, change(visible), text && change(text), html && change(html)]
    .filter(Boolean)
    .join("\n\n");
}

/** Only validated identifiers can create a Discord mention in the heading. */
export function providerReview(
  op: Pick<OperationInfo, "domain" | "name">,
  input: z.JSONType,
  blast: boolean,
) {
  const cloud =
    op.domain === "cloudflare" && op.name === "execute" ? cloudAction(input) : undefined;
  const safe = redactProviderSecrets(cloud ?? input, op.name);
  const fields = z.record(z.string(), jsonType()).safeParse(safe).data ?? {};
  if (op.domain === "resend") return mailPreview(fields, op.name !== "send-email");
  if (sendsCloudMail(cloud) && z.util.isObject(fields.body)) return mailPreview(fields.body, false);
  const target = z.util.isObject(fields.data) ? fields.data : fields;
  if (blast && op.domain === "cms" && op.name.endsWith("Emails")) {
    const { body, ...details } = target;
    delete details.send;
    return ["Send this email to event subscribers", change(details), change(body ?? "")].join(
      "\n\n",
    );
  }
  const key = ["title", "subject", "name", "slug", "filename", "event"].find(
    (candidate) =>
      z
        .string()
        .min(1)
        .max(90)
        .regex(/^[^\p{Cc}\p{Cf}`*~|<>[\]\\]+$/u)
        .safeParse(target[candidate]).success,
  );
  const label = key && z.string().safeParse(target[key]).data;
  if (key) delete target[key];
  if (blast) {
    if (z.boolean().safeParse(fields.send).data) delete fields.send;
    if (z.boolean().safeParse(target.send).data) delete target.send;
  }
  const action = heading(op, fields, label);
  return [
    action,
    blast && op.domain === "cms" ? "This can email event subscribers." : "",
    change(fields),
  ]
    .filter(Boolean)
    .join("\n");
}
