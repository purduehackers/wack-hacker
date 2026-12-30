/** @fileoverview Describe the validated change on the approval card without exposing provider credentials. */

import { DISCORD_GUILD_ID } from "@wack/discord/constants.ts";
import { z, json as jsonType } from "zod";

import { discordId } from "../../../lib/policy.ts";
import type { OperationInfo } from "./catalog.ts";
import { redactProviderSecrets } from "./lib/policy/provider-redaction.ts";
import { cloudAction } from "./scope.ts";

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
  const target = z.util.isObject(fields.data) ? fields.data : fields;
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
  return [action, blast ? "This can email event subscribers." : "", change(fields)]
    .filter(Boolean)
    .join("\n");
}
