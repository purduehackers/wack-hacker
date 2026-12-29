/** @fileoverview Only provider acknowledgements can settle writes. Retain a digest instead of provider data. */
import { createHash } from "node:crypto";

import { Result } from "better-result";
import { z, json as jsonType } from "zod";

import type { OperationInfo } from "./catalog.ts";
import { isString } from "./lib/serialization.ts";
import { blast } from "./policy.ts";

const object = z.record(z.string(), jsonType());
type Body = z.output<typeof object>;
const id = z.union([z.string().trim().min(1), z.int().positive()]);
const refused = z.union([
  z.object({ ok: z.literal(false) }),
  z.object({ success: z.literal(false) }),
  z.object({ sent: z.literal(false) }),
  z.object({ accepted: z.literal(false) }),
  z.object({
    status: z
      .string()
      .regex(
        /^(?:failed|rejected|refused|bounced|cancelled|canceled|undeliverable|suppressed|pending|unknown|error|still_marked)$/iu,
      ),
  }),
  z.object({ errors: z.array(jsonType()).min(1) }),
  z.object({ failed: z.array(jsonType()).min(1) }),
]);
function identified(value: unknown) {
  const data = object.safeParse(value).data;
  return (
    !!data &&
    !data.error &&
    !refused.safeParse(data).success &&
    [data.id, data.node_id, data.sha, data.uuid].some((key) => id.safeParse(key).success)
  );
}

const yes = z.literal(true);
type Provider = Pick<OperationInfo, "domain" | "key">;

/** These adapters project a successful empty HTTP response to a named acknowledgement. */
function githubReceipt(key: string, body: Body) {
  if (key.startsWith("github_delete_")) return yes.safeParse(body.deleted).success;
  if (key.startsWith("github_remove_") && key !== "github_remove_requested_reviewers")
    return yes.safeParse(body.removed).success;
  if (key.startsWith("github_create_or_update_") && key !== "github_create_or_update_environment")
    return yes.safeParse(body.created_or_updated).success;
  switch (key) {
    case "github_invite_org_member":
    case "github_add_team_member":
      return (body.state === "active" || body.state === "pending") && !!body.role;
    case "github_add_collaborator":
      return id.safeParse(body.invitation_id).success || body.status === 204;
    case "github_update_repository":
      return !!body.html_url && !!body.name;
    case "github_cancel_repo_invitation":
      return yes.safeParse(body.revoked).success;
    case "github_lock_issue":
      return yes.safeParse(body.locked).success;
    case "github_unlock_issue":
      return yes.safeParse(body.unlocked).success;
    case "github_request_reviewers":
    case "github_remove_requested_reviewers":
      return !!body.number && Array.isArray(body.requested_reviewers);
    case "github_set_branch_protection":
      return yes.safeParse(body.updated).success;
    default:
      return (
        identified(body) ||
        identified(body.commit) ||
        identified(body.content) ||
        yes.safeParse(body.ok).success
      );
  }
}
function acknowledged({ domain, key }: Provider, body: Body) {
  if (body.error || body.isError || refused.safeParse(body).success) return false;
  switch (domain) {
    case "discord":
      return (
        yes.safeParse(body.success).success ||
        identified(body) ||
        [
          "channel",
          "message",
          "emoji",
          "event",
          "role",
          "webhook",
          "sticker",
          "thread",
          "rule",
          "guild",
        ].some((key) => identified(body[key]))
      );
    case "cloudflare":
      return yes.safeParse(body.success).success;
    case "github":
      return githubReceipt(key, body);
    case "notion":
      return identified(body) && body.object !== "error";
    case "vercel":
      return (
        identified(body) ||
        yes.safeParse(body.ok).success ||
        yes.safeParse(body.success).success ||
        z.array(jsonType()).min(1).safeParse(body.created).success
      );
    case "linear":
      return (
        identified(body) ||
        yes.safeParse(body.success).success ||
        id.safeParse(body.identifier).success
      );
    case "buffer":
      return (
        identified(body) ||
        identified(body.post) ||
        identified(body.idea) ||
        yes.safeParse(body.success).success
      );
    case "cms":
      return identified(body) || identified(body.doc);
    case "resend":
      return identified(body) || identified(body.data);
    default:
      return otherReceipt({ domain, key }, body);
  }
}
function otherReceipt({ domain, key }: Provider, body: Body) {
  switch (domain) {
    case "figma":
      return (
        identified(body) ||
        (key.startsWith("figma_delete_") && yes.safeParse(body.deleted).success) ||
        (key === "figma_add_reaction" && yes.safeParse(body.success).success) ||
        [body.links_created, body.links_updated].some(
          (links) => Array.isArray(links) && links.length > 0 && links.every(identified),
        ) ||
        (key === "figma_modify_variables" && !!object.safeParse(body.meta).data?.tempIdToRealId)
      );
    case "sentry":
      return (
        identified(body) ||
        (key.startsWith("sentry_delete_") && yes.safeParse(body.deleted).success) ||
        (key.startsWith("sentry_remove_") && yes.safeParse(body.removed).success)
      );
    case "hunter":
      return (
        identified(body) || id.safeParse(body.email).success || id.safeParse(body.result).success
      );
    case "phack":
      return (
        (body.status === "created" || body.status === "same") &&
        z
          .string()
          .regex(/^https:\/\/phack\.rs\/[\w-]+$/u)
          .safeParse(body.url).success
      );
    case "media":
      return (
        yes.safeParse(body.ok).success &&
        z.url({ protocol: /^https$/u }).safeParse(body.url).success
      );
    case "commit-overflow":
      return (
        yes.safeParse(body.ok).success &&
        ["published", "already_published", "unsaved", "not_marked"].some(
          (status) => body.status === status,
        ) &&
        id.safeParse(object.safeParse(body.post).data?.message).success
      );
    default:
      return false;
  }
}

/** Inspect nested provider delivery results before accepting an outer transport success. */
function adverse(value: z.JSONType, depth = 0): boolean {
  if (depth > 12) return true;
  if (Array.isArray(value)) return value.some((item) => adverse(item, depth + 1));
  if (!(value instanceof Object)) return false;
  if (value.error || value.isError || refused.safeParse(value).success) return true;
  return Object.entries(value).some(([key, child]) => {
    if (/^(?:permanent_?bounces|bounces|failures|rejected|undelivered)$/iu.test(key))
      return Array.isArray(child) ? child.length > 0 : !!child;
    return adverse(child, depth + 1);
  });
}

function mail(op: Provider, body: Body, input: unknown) {
  const delivery = object.safeParse(body.delivery ?? body.result ?? body.data).data ?? body;
  if (op.domain === "cloudflare") {
    if (!id.safeParse(delivery.message_id).success) return "unknown";
    if (Array.isArray(delivery.queued) && delivery.queued.length) return "accepted";
    return Array.isArray(delivery.delivered) && delivery.delivered.length ? "delivered" : "unknown";
  }
  if (op.domain === "cms" && (!input || !blast(op, input))) return "unknown";
  if (delivery.status === "draft" || z.literal(false).safeParse(delivery.delivered).success)
    return "unknown";
  if (delivery.status === "delivered" || yes.safeParse(delivery.delivered).success)
    return "delivered";
  if (
    op.domain === "resend" ||
    yes.safeParse(delivery.sent).success ||
    yes.safeParse(delivery.accepted).success
  )
    return "accepted";
  return "unknown";
}

function effect(op: Provider, body: Body, input: unknown) {
  if (op.domain === "resend" && op.key.startsWith("resend__send-")) return mail(op, body, input);
  if (
    op.domain === "cloudflare" &&
    (input === undefined ||
      /\/sending\/send\b/u.test(JSON.stringify(input)) ||
      object.safeParse(body.result).data?.message_id)
  )
    return mail(op, body, input);
  if (
    op.domain === "cms" &&
    (blast(op, input) || (input === undefined && /(?:Emails|Events)$/u.test(op.key)))
  )
    return mail(op, body, input);
  return /(?:^|_)create/iu.test(op.key) ? "created" : "applied";
}

/** A provider accepting an email does not establish that it reached the recipient. */
export function receipt(op: Provider, output: unknown, input?: unknown) {
  const data = isString(output)
    ? Result.try((): unknown => JSON.parse(output)).unwrapOr(output)
    : output;
  const outer = object.safeParse(data).data;
  const body =
    op.domain === "vercel" && outer?.result !== undefined
      ? object.safeParse(outer.result).data
      : outer;
  const unknown = { status: "unknown" } as const;
  if (!body || !outer) return unknown;
  if (
    (op.domain === "resend" &&
      op.key.startsWith("resend__send-") &&
      (body.status === "cancelled" || body.status === "canceled" || body.status === "rejected")) ||
    (op.domain === "phack" && body.status === "exists")
  )
    return { status: "failed" } as const;
  if (adverse(outer) || !acknowledged(op, body)) return unknown;
  const target = object.safeParse(input).data?.id;
  if (op.domain === "cms" && target !== undefined) {
    const expected = id.safeParse(target).data;
    const actual = id.safeParse(body.id ?? object.safeParse(body.doc).data?.id).data;
    if (!expected || expected.toString() !== actual?.toString()) return unknown;
  }
  const stage = effect(op, body, input);
  if (stage === "unknown") return unknown;
  const proof = createHash("sha256")
    .update(JSON.stringify([op.key, body]))
    .digest("hex");
  return { status: "confirmed", providerReceipt: [op.domain, stage, proof].join(":") } as const;
}
