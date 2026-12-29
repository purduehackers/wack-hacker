/** @fileoverview Only provider acknowledgements can settle writes. Retain a digest instead of provider data. */
import { createHash } from "node:crypto";

import { Result } from "better-result";
import { z, json as jsonType } from "zod";

import type { OperationInfo } from "./catalog.ts";
import { isString } from "./lib/serialization.ts";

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
      .regex(/^(?:failed|rejected|refused|bounced|pending|unknown|error|still_marked)$/iu),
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
function acknowledged(domain: string, body: Body) {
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
      return (
        identified(body) ||
        identified(body.commit) ||
        identified(body.content) ||
        yes.safeParse(body.ok).success
      );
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
      return otherReceipt(domain, body);
  }
}
function otherReceipt(domain: string, body: Body) {
  switch (domain) {
    case "hunter":
      return (
        identified(body) || id.safeParse(body.email).success || id.safeParse(body.result).success
      );
    case "media":
      return (
        yes.safeParse(body.ok).success &&
        z.url({ protocol: /^https$/u }).safeParse(body.url).success
      );
    case "shopping":
      return !!(body.added || body.asin || body.removed || body.cleared);
    case "commit-overflow":
      return (
        yes.safeParse(body.ok).success &&
        ["published", "already_published", "unsaved"].some((status) => body.status === status) &&
        id.safeParse(object.safeParse(body.post).data?.message).success
      );
    default:
      return identified(body) || yes.safeParse(body.success).success;
  }
}

/** Reject error envelopes and missing evidence even after a successful transport. */
export function receipt(op: Pick<OperationInfo, "domain" | "key">, output: unknown) {
  const data = isString(output)
    ? Result.try((): unknown => JSON.parse(output)).unwrapOr(output)
    : output;
  const outer = object.safeParse(data).data;
  const body =
    op.domain === "vercel" && outer?.result !== undefined
      ? object.safeParse(outer.result).data
      : outer;
  const unknown = { status: "unknown" } as const;
  if (!body || outer?.error || refused.safeParse(outer).success || !acknowledged(op.domain, body))
    return unknown;
  const proof = createHash("sha256")
    .update(JSON.stringify([op.key, body]))
    .digest("hex");
  return { status: "confirmed", providerReceipt: op.domain + ":" + proof } as const;
}
