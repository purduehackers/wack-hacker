/** @fileoverview Resolve operators' immutable deployment origins before sending an ingress credential. */
import { createHash } from "node:crypto";

import { executionIdentitySchema, type ExecutionBinding } from "@repo/shared/conversations";
import { InvalidInput } from "@repo/shared/errors";
import { jsonCodec } from "@repo/shared/json";
import { Result } from "@repo/shared/result";
import { z } from "zod";

// Check the raw spelling first. URL normalization alone accepts paths such as /a/.. and hides them.
const loopback = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/iu;
const deployment =
  /^https:\/\/(?![\w-]*-git-)[a-z0-9][a-z0-9-]*-[a-z0-9]{9}-[a-z0-9][a-z0-9-]*\.vercel\.app(?::443)?\/?$/iu;

/** Only immutable Vercel origins may receive a Deployment Protection credential. */
export function isDeploymentOrigin(origin: string) {
  return deployment.test(origin);
}

const originSchema = z
  .string()
  .refine(
    (value) => loopback.test(value) || isDeploymentOrigin(value),
    "expected an immutable HTTPS Vercel deployment or loopback origin",
  )
  .pipe(z.url({ normalize: true }))
  .transform((url) => url.replace(/\/$/u, ""));

export const executionTargetSchema = z
  .strictObject({
    identity: executionIdentitySchema,
    origin: originSchema,
    enabled: z.boolean(),
    capabilities: z.array(z.literal("session-affinity-v1")),
    protectionBypass: z
      .string()
      .regex(/^[!-~]+$/u, "expected a visible ASCII token")
      .optional(),
  })
  .refine((target) => target.protectionBypass === undefined || isDeploymentOrigin(target.origin), {
    path: ["protectionBypass"],
    message: "requires an immutable HTTPS Vercel deployment",
  });

const registry = z
  .strictObject({
    current: z.string().min(1),
    legacy: z.string().min(1),
    targets: z.array(executionTargetSchema).min(1).max(32),
  })
  .superRefine((config, ctx) => {
    const ids = new Set<string>();
    const origins = new Set<string>();
    const projects = new Map<string, string>();
    for (const [index, target] of config.targets.entries()) {
      const { id, projectId, runtime, sandbox } = target.identity;
      if (ids.has(id))
        ctx.addIssue({
          code: "custom",
          path: ["targets", index, "identity", "id"],
          message: "duplicate deployment ID",
        });
      ids.add(id);
      if (origins.has(target.origin))
        ctx.addIssue({
          code: "custom",
          path: ["targets", index, "origin"],
          message: "duplicate deployment origin",
        });
      origins.add(target.origin);
      if (!target.enabled) continue;
      if (runtime !== "eve-1.30.0" && runtime !== "eve-0.31.3")
        ctx.addIssue({
          code: "custom",
          path: ["targets", index, "identity", "runtime"],
          message: "unsupported execution runtime",
        });
      if (
        sandbox !== "vercel-sandbox-v1" &&
        !(runtime === "eve-1.30.0" && sandbox === "durable-bash-v2")
      )
        ctx.addIssue({
          code: "custom",
          path: ["targets", index, "identity", "sandbox"],
          message: "unsupported sandbox for execution runtime",
        });
      if (!target.capabilities.includes("session-affinity-v1"))
        ctx.addIssue({
          code: "custom",
          path: ["targets", index, "capabilities"],
          message: "enabled deployments require session affinity",
        });
      // Eve 0.31.3 asks Workflow for the latest deployment when it starts children.
      const retained = projects.get(projectId);
      if (retained !== undefined && retained !== runtime)
        ctx.addIssue({
          code: "custom",
          path: ["targets", index, "identity", "projectId"],
          message: "incompatible runtimes require separate Workflow projects",
        });
      projects.set(projectId, runtime);
    }
    for (const key of ["current", "legacy"] as const) {
      if (!config.targets.some((target) => target.enabled && target.identity.id === config[key]))
        ctx.addIssue({ code: "custom", path: [key], message: "must select an enabled deployment" });
    }
  });

export type ExecutionTarget = z.output<typeof executionTargetSchema>;
export type ExecutionTargets = z.output<typeof registry>;

const registryText = jsonCodec(registry);

/** Fail configuration before the gateway accepts work or contacts a deployment. */
export function parseExecutionTargets(value: string): Result<ExecutionTargets, InvalidInput> {
  const parsed = registryText.safeParse(value);
  if (parsed.success) return Result.ok(parsed.data);
  return Result.err(
    new InvalidInput({
      subject: "AGENT_EXECUTION_TARGETS",
      // Zod can include unknown keys in diagnostics. Only emit our own messages and schema paths.
      issues: parsed.error.issues.map((issue) =>
        [
          ...issue.path,
          issue.code === "custom" ? issue.message : "invalid configuration value",
        ].join(" "),
      ),
    }),
  );
}

/** Persist a fingerprint instead of a network destination in conversation records. */
export function originHash(origin: string): string {
  return createHash("sha256")
    .update(URL.parse(origin)?.origin ?? origin)
    .digest("hex");
}

/** A missing or changed owner requires restoring its original configuration. */
export function targetForBinding(
  config: ExecutionTargets,
  binding: ExecutionBinding,
): Result<ExecutionTarget, InvalidInput> {
  const target = config.targets.find(({ identity }) => identity.id === binding.identity.id);
  if (
    !target?.enabled ||
    target.identity.runtime !== binding.identity.runtime ||
    target.identity.projectId !== binding.identity.projectId ||
    target.identity.sandbox !== binding.identity.sandbox ||
    originHash(target.origin) !== binding.originHash ||
    !target.capabilities.includes("session-affinity-v1")
  ) {
    return Result.err(
      new InvalidInput({
        subject: "execution binding",
        issues: ["the original deployment is unavailable or changed"],
      }),
    );
  }
  return Result.ok(target);
}
