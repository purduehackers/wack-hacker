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

/** Resend sends a saved broadcast by ID. Bind the displayed draft to the same fingerprint at dispatch. */
export async function reviewPayload(
  op: Pick<OperationInfo, "key">,
  input: z.JSONType,
  {
    read = fetch,
    recovery = false,
  }: { read?: (url: string, init: RequestInit) => Promise<Response>; recovery?: boolean } = {},
) {
  if (op.key !== "resend__send-broadcast") return Result.ok(input);
  const args = z.record(z.string(), jsonType()).safeParse(input).data;
  const id = z.uuid().safeParse(args?.broadcastId ?? args?.broadcast_id ?? args?.id).data;
  const token = process.env.RESEND_API_KEY;
  if (!args || !id || !token) return Result.err(new DraftUnavailable());
  const result = await Result.tryPromise({
    try: async () => {
      const response = await read("https://api.resend.com/broadcasts/" + id, {
        headers: { Authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      return response.ok && broadcast.safeParse(await response.json()).data;
    },
    catch: () => new DraftUnavailable(),
  });
  if (result.isErr()) return result;
  if (!result.value) return Result.err(new DraftUnavailable());
  const { status, ...draft } = result.value;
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

function mailPreview(fields: Record<string, z.JSONType>, broadcast: boolean) {
  const { draft, ...options } = fields;
  const mail = broadcast && z.util.isObject(draft) ? { ...options, ...draft } : fields;
  const { text, html, ...envelope } = mail;
  const title = broadcast ? "Send this broadcast draft" : "Send this email draft";
  return [title, change(envelope), text && change(text), html && change(html)]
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
