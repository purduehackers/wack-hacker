import { Result } from "better-result";
import { json, z } from "zod";

import { InvalidInput } from "../../../../../../shared/core/errors.ts";

export const bufferResultSchema = z.strictObject({
  ok: z.boolean(),
  operation: z.string(),
  data: json(),
  errors: z.array(z.string()),
  rateLimit: z.string().optional(),
});
export type BufferResult = z.output<typeof bufferResultSchema>;

/** Buffer embeds typed failures in otherwise successful mutation payloads. */
export function mutationErrors(value: z.JSONType): string[] {
  if (Array.isArray(value)) return value.flatMap(mutationErrors);
  if (!z.util.isObject(value)) return [];
  const name = z.string().safeParse(value.__typename).data ?? "";
  const message = z.string().safeParse(value.message).data;
  const own = /(?:Error|Failure)$/u.test(name) ? [message ?? name] : [];
  return [...own, ...Object.values(value).flatMap(mutationErrors)];
}

/** ID-only operations require every account membership to match an allowed organization. */
export function assertOrganizationScope(
  organizations: readonly string[],
  allowed: readonly string[],
): Result<void, InvalidInput> {
  if (organizations.length === 0 || organizations.some((id) => !allowed.includes(id)))
    return Result.err(
      new InvalidInput({
        subject: "Buffer account",
        issues: [
          "Configure all account memberships in BUFFER_ORGANIZATION_IDS or use a scoped account",
        ],
      }),
    );
  return Result.ok();
}
