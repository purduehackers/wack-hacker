/**
 * @fileoverview Fence concurrent bot replacements with a Redis lease.
 * Promote a sandbox only after its gateway reports readiness on /health.
 * The caller supplies credentials and a validated container environment.
 */

import { createHash } from "node:crypto";

import {
  BOT_ACTIVE_GENERATION_KEY,
  BOT_SUPERVISOR_FENCE_KEY,
  BOT_SUPERVISOR_MUTEX_KEY,
  BotSupervisorCoordinationFailed,
  InvalidBotActiveGeneration,
  readActiveBotGeneration,
  type ActiveBotGeneration,
} from "@repo/shared/bot/generation";
import { readyHealthReportSchema } from "@repo/shared/bot/health";
import { messageOf } from "@repo/shared/errors";
import type { RedisClient } from "@repo/shared/redis";
import type { Sandbox } from "@vercel/sandbox";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

import { storedInt, storedJson } from "../schema.ts";
import { isManaged, LIST_FILTER_TAG, MANAGED_TAGS, withinFence } from "./ownership.ts";

export { BotSupervisorCoordinationFailed, InvalidBotActiveGeneration };

/** The port the bot process listens on inside its sandbox. */
export const BOT_PORT_DEFAULT = 8080;
const BOT_SANDBOX_TIMEOUT_MS = 24 * 60 * 60_000;
const BOT_SANDBOX_REFRESH_WINDOW_MS = 30 * 60_000;

const HEALTH_PATH = "/health";
const HEALTH_READY_TIMEOUT_MS = 2 * 60_000;
const HEALTH_REQUEST_TIMEOUT_MS = 5_000;
const HEALTH_POLL_INTERVAL_MS = 2_000;
const DRAIN_TIMEOUT_MS = 20_000;
const MUTEX_TTL_MS = 10 * 60_000;

const ACQUIRE_MUTEX_SCRIPT = `
-- wack:bot-sandbox:acquire
if redis.call("EXISTS", KEYS[1]) == 1 then return false end
local generation = redis.call("INCR", KEYS[2])
local lease = ARGV[1] .. ":" .. tostring(generation)
redis.call("SET", KEYS[1], lease, "PX", tonumber(ARGV[2]))
return cjson.encode({ lease = lease, generation = generation })
`;

const RENEW_MUTEX_SCRIPT = `
-- wack:bot-sandbox:renew
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
return 1
`;

const RELEASE_MUTEX_SCRIPT = `
-- wack:bot-sandbox:release
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("DEL", KEYS[1])
return 1
`;

const COMMIT_GENERATION_SCRIPT = `
-- wack:bot-sandbox:commit
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return -1 end
local current = redis.call("GET", KEYS[2])
if ARGV[2] == "" then
  if current then return 0 end
else
  if not current then return 0 end
  local decoded = cjson.decode(current)
  if tostring(decoded.generation) ~= ARGV[2] or decoded.sandboxName ~= ARGV[3] then
    return 0
  end
end
local next = cjson.decode(ARGV[4])
if tonumber(next.generation) ~= tonumber(ARGV[5]) then return -2 end
if current then
  local decoded = cjson.decode(current)
  if tonumber(next.generation) <= tonumber(decoded.generation) then return -2 end
end
redis.call("SET", KEYS[2], ARGV[4])
return 1
`;

type BotSandboxOperation =
  | "create-candidate"
  | "inspect-active"
  | "list-orphans"
  | "reconcile"
  | "start-bot"
  | "signal-old"
  | "stop-sandbox"
  | "delete-sandbox";

/** Reject invalid deployment settings before acquiring a lease. */
export class InvalidBotSandboxConfig extends TaggedError("InvalidBotSandboxConfig")<{
  field: "BOT_IMAGE" | "botEnv" | "credentials";
  detail: string;
  message: string;
}> {
  constructor(props: { field: "BOT_IMAGE" | "botEnv" | "credentials"; detail: string }) {
    super({ ...props, message: `invalid bot sandbox ${props.field}: ${props.detail}` });
  }
}

/** A concurrent supervisor owns the lease. A later tick can retry. */
export class BotSupervisorBusy extends TaggedError("BotSupervisorBusy")<{
  message: string;
}> {
  constructor() {
    super({ message: "another bot sandbox supervisor holds the mutex" });
  }
}

/** Stop a stale supervisor before it can overwrite a newer generation. */
export class BotSupervisorFenceLost extends TaggedError("BotSupervisorFenceLost")<{
  generation: number;
  stage: string;
  message: string;
}> {
  constructor(props: { generation: number; stage: string }) {
    super({
      ...props,
      message: `bot sandbox supervisor generation ${props.generation} lost its fence at ${props.stage}`,
    });
  }
}

/** Identify the API operation and sandbox that failed. */
export class BotSandboxOperationFailed extends TaggedError("BotSandboxOperationFailed")<{
  operation: BotSandboxOperation;
  sandboxName?: string;
  detail: string;
  message: string;
}> {
  constructor(props: { operation: BotSandboxOperation; sandboxName?: string; detail: string }) {
    super({
      ...props,
      message: `bot sandbox ${props.operation} failed${
        props.sandboxName === undefined ? "" : ` for ${props.sandboxName}`
      }: ${props.detail}`,
    });
  }
}

/** Report failed readiness checks together with any candidate cleanup issues. */
export class BotSandboxUnhealthy extends TaggedError("BotSandboxUnhealthy")<{
  sandboxName: string;
  detail: string;
  cleanupIssues: readonly string[];
  message: string;
}> {
  constructor(props: { sandboxName: string; detail: string; cleanupIssues?: readonly string[] }) {
    const cleanupIssues = props.cleanupIssues ?? [];
    super({
      ...props,
      cleanupIssues,
      message: `bot sandbox ${props.sandboxName} did not become ready: ${props.detail}${
        cleanupIssues.length === 0 ? "" : `; cleanup: ${cleanupIssues.join("; ")}`
      }`,
    });
  }
}

/** Keep all cleanup failures so an operator can locate the remaining sandboxes. */
export class BotSandboxCleanupFailed extends TaggedError("BotSandboxCleanupFailed")<{
  issues: readonly string[];
  message: string;
}> {
  constructor(issues: readonly string[]) {
    super({ issues, message: `bot sandbox cleanup failed: ${issues.join("; ")}` });
  }
}

export type BotSandboxSupervisorError =
  | InvalidBotSandboxConfig
  | BotSupervisorBusy
  | BotSupervisorCoordinationFailed
  | InvalidBotActiveGeneration
  | BotSupervisorFenceLost
  | BotSandboxOperationFailed
  | BotSandboxUnhealthy
  | BotSandboxCleanupFailed;

export type BotSandboxSupervisorOutcome =
  | {
      readonly status: "healthy";
      readonly active: ActiveBotGeneration;
      readonly remainingMs: number;
    }
  | {
      readonly status: "replaced";
      readonly active: ActiveBotGeneration;
      readonly previousSandboxName?: string;
    };

/** Derive request and response types from the installed Vercel SDK. */
type SandboxCreateParams = NonNullable<Parameters<typeof Sandbox.create>[0]>;
type SandboxGetParams = Parameters<typeof Sandbox.get>[0];
type SandboxListParams = NonNullable<Parameters<typeof Sandbox.list>[0]>;
type SdkSandbox = Awaited<ReturnType<typeof Sandbox.get>>;
type SdkSandboxPaginator = Awaited<ReturnType<typeof Sandbox.list>>;
type SdkBotCommand = Awaited<ReturnType<SdkSandbox["getCommand"]>>;

/** Explicit access-token credentials. Omit this record to use Vercel OIDC. */
export type BotSandboxCredentials = Pick<
  Extract<SandboxCreateParams, { readonly token: string }>,
  "token" | "teamId" | "projectId"
>;

/** Bind sandbox calls to one Vercel identity for an entire reconcile tick. */
interface SandboxApi {
  readonly hasStatus: (cause: unknown, status: number) => boolean;
  readonly create: (input: SandboxCreateParams) => Promise<SdkSandbox>;
  readonly get: (input: SandboxGetParams) => Promise<SdkSandbox>;
  readonly list: (input: SandboxListParams) => Promise<SdkSandboxPaginator>;
}

/** Restrict the supervisor to the Redis commands it uses. */
type SupervisorRedis = Pick<RedisClient, "eval" | "get">;

const requiredValue = z.string().regex(/\S/u);

/** Select only these required settings when projecting the agent environment into the bot. */
export const requiredBotEnvironment = z.object({
  DISCORD_BOT_TOKEN: requiredValue,
  DISCORD_BOT_CLIENT_ID: requiredValue,
  AGENT_URL: requiredValue,
  AGENT_INGRESS_SECRET: requiredValue,
  BOT_INGRESS_SECRET: requiredValue,
  REDIS_URL: requiredValue,
  VERCEL_API_TOKEN: requiredValue,
  PHACK_TOKEN: requiredValue,
  PHACK_URL: requiredValue,
  DASHBOARD_GLOBAL_CONFIG: requiredValue,
  PAYLOAD_CMS_API_KEY: requiredValue,
  SHIP_API_KEY: requiredValue,
  PHACK_API_KEY: requiredValue,
  GROQ_API_KEY: requiredValue,
  AI_GATEWAY_API_KEY: requiredValue,
  INSTAGRAM_USER_ID: requiredValue,
  INSTAGRAM_ACCESS_TOKEN: requiredValue,
});

const containerEnvironment = requiredBotEnvironment.catchall(z.string());
export type BotProcessEnvironment = Readonly<z.output<typeof containerEnvironment>>;

export interface BotSandboxSupervisorDeps {
  readonly redis: SupervisorRedis;
  /** Specify the VCR image by digest to pin each generation. */
  readonly image: string;
  /** A validated bot-process record supplied by the composition root. */
  readonly botEnv: BotProcessEnvironment;
  /** Omit to authenticate with the host's Vercel OIDC identity. */
  readonly credentials?: BotSandboxCredentials;
}

export interface BotSandboxSupervisor {
  readonly ensure: () => Promise<Result<BotSandboxSupervisorOutcome, BotSandboxSupervisorError>>;
}

interface Lease {
  readonly value: string;
  readonly generation: number;
}

interface ValidatedConfig {
  readonly image: string;
  readonly imageDigest: string;
  readonly env: Record<string, string>;
  readonly port: number;
  readonly credentials: BotSandboxCredentials | undefined;
}

interface HealthResult {
  readonly ready: boolean;
  readonly detail: string;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function immutableImageDigest(image: string): string | undefined {
  const match = /@sha256:([a-f0-9]{64})$/u.exec(image);
  return match?.[1];
}

function validateImage(
  image: string,
): Result<{ readonly image: string; readonly digest: string }, InvalidBotSandboxConfig> {
  if (image !== image.trim() || /\s/u.test(image)) {
    return Result.err(
      new InvalidBotSandboxConfig({ field: "BOT_IMAGE", detail: "must not contain whitespace" }),
    );
  }
  const digest = immutableImageDigest(image);
  if (digest === undefined) {
    return Result.err(
      new InvalidBotSandboxConfig({
        field: "BOT_IMAGE",
        detail:
          "must end in @sha256:<64 lowercase hex characters>; tags and bare repositories are mutable",
      }),
    );
  }
  const repository = image.slice(0, -("@sha256:".length + digest.length));
  if (
    repository.length === 0 ||
    repository.startsWith("/") ||
    repository.endsWith("/") ||
    !/^[a-z0-9][a-z0-9._/-]*$/u.test(repository)
  ) {
    return Result.err(
      new InvalidBotSandboxConfig({
        field: "BOT_IMAGE",
        detail: "has an invalid VCR repository name",
      }),
    );
  }
  return Result.ok({ image, digest });
}

function validateBotEnv(
  source: BotProcessEnvironment,
): Result<
  { readonly env: Record<string, string>; readonly port: number },
  InvalidBotSandboxConfig
> {
  const parsed = containerEnvironment.safeParse(source);
  if (!parsed.success) {
    const key = parsed.error.issues[0]?.path[0];
    return Result.err(
      new InvalidBotSandboxConfig({
        field: "botEnv",
        detail:
          key === undefined
            ? "must be a record"
            : `${String(key)} must be a valid environment string`,
      }),
    );
  }
  const env = parsed.data;
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
      return Result.err(
        new InvalidBotSandboxConfig({
          field: "botEnv",
          detail: `contains an invalid variable name: ${key}`,
        }),
      );
    }
    if (value.includes("\0")) {
      return Result.err(
        new InvalidBotSandboxConfig({
          field: "botEnv",
          detail: `${key} must be a string without NUL characters`,
        }),
      );
    }
  }

  const portText = env["PORT"] ?? String(BOT_PORT_DEFAULT);
  const port = Number(portText);
  if (!/^\d{1,5}$/u.test(portText) || port < 1 || port > 65_535) {
    return Result.err(
      new InvalidBotSandboxConfig({
        field: "botEnv",
        detail: "PORT must be an integer between 1 and 65535",
      }),
    );
  }
  env["PORT"] = String(port);
  return Result.ok({ env, port });
}

function validateCredentials(
  credentials: BotSandboxCredentials | undefined,
): Result<BotSandboxCredentials | undefined, InvalidBotSandboxConfig> {
  if (credentials === undefined) return Result.ok(undefined);
  for (const key of ["token", "teamId", "projectId"] as const) {
    if (!credentials[key].trim()) {
      return Result.err(
        new InvalidBotSandboxConfig({
          field: "credentials",
          detail: `${key} must be non-empty when explicit credentials are supplied`,
        }),
      );
    }
  }
  return Result.ok(credentials);
}

function validateConfig(
  deps: BotSandboxSupervisorDeps,
): Result<ValidatedConfig, InvalidBotSandboxConfig> {
  const image = validateImage(deps.image);
  if (Result.isError(image)) return image;
  const bot = validateBotEnv(deps.botEnv);
  if (Result.isError(bot)) return bot;
  const credentials = validateCredentials(deps.credentials);
  if (Result.isError(credentials)) return credentials;

  return Result.ok({
    image: image.value.image,
    imageDigest: image.value.digest,
    env: bot.value.env,
    port: bot.value.port,
    credentials: credentials.value,
  });
}

function createSandboxApi(
  { Sandbox, APIError }: typeof import("@vercel/sandbox"),
  credentials?: BotSandboxCredentials,
): SandboxApi {
  const auth = credentials ?? {};
  return {
    hasStatus: (cause, status) => cause instanceof APIError && cause.response.status === status,
    create: (input) => Sandbox.create({ ...input, ...auth }),
    get: (input) => Sandbox.get({ ...input, ...auth }),
    list: (input) => Sandbox.list({ ...input, ...auth }),
  };
}

/** Redis can return a lease as JSON text or an object, with a numeric or decimal generation. */
const leaseSchema = storedJson(
  z.looseObject({
    lease: z.string().min(1),
    generation: storedInt.pipe(z.int().min(1)),
  }),
).transform((decoded): Lease => ({ value: decoded.lease, generation: decoded.generation }));

function healthUrlFor(
  sandbox: SdkSandbox,
  port: number,
): Result<string, BotSandboxOperationFailed> {
  const invalidDomain = (detail: string) =>
    new BotSandboxOperationFailed({
      operation: "inspect-active",
      sandboxName: sandbox.name,
      detail,
    });
  const parsed = Result.try({
    try: () => new URL(sandbox.domain(port)),
    catch: (cause) => invalidDomain(messageOf(cause)),
  });
  if (Result.isError(parsed)) return parsed;
  if (parsed.value.protocol !== "https:") {
    return Result.err(invalidDomain("sandbox health domain is not HTTPS"));
  }
  return Result.ok(`${parsed.value.origin}${HEALTH_PATH}`);
}

async function checkHealth(healthUrl: string): Promise<HealthResult> {
  const probe = await Result.tryPromise(async () => {
    const response = await fetch(healthUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      return { ready: false, detail: `GET /health returned ${response.status}` };
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.startsWith("application/json")) {
      return { ready: false, detail: "GET /health did not return application/json" };
    }
    const text = await response.text();
    if (text.length > 4_096) {
      return { ready: false, detail: "GET /health response exceeded 4096 characters" };
    }
    const body = Result.try((): unknown => JSON.parse(text));
    if (Result.isError(body)) {
      return { ready: false, detail: "GET /health returned invalid JSON" };
    }
    return readyHealthReportSchema.safeParse(body.value).success
      ? { ready: true, detail: "ready" }
      : { ready: false, detail: "GET /health returned an invalid or not-ready report" };
  });
  return Result.isError(probe)
    ? { ready: false, detail: messageOf(probe.error.cause) }
    : probe.value;
}

function coordinationFailure(operation: BotSupervisorCoordinationFailed["operation"]) {
  return (cause: unknown) =>
    new BotSupervisorCoordinationFailed({ operation, detail: messageOf(cause) });
}

async function acquireLease(
  redis: SupervisorRedis,
  owner: string,
): Promise<Result<Lease, BotSupervisorBusy | BotSupervisorCoordinationFailed>> {
  const raw = await Result.tryPromise({
    try: () =>
      redis.eval(
        ACQUIRE_MUTEX_SCRIPT,
        [BOT_SUPERVISOR_MUTEX_KEY, BOT_SUPERVISOR_FENCE_KEY],
        [owner, MUTEX_TTL_MS],
      ),
    catch: coordinationFailure("acquire"),
  });
  if (Result.isError(raw)) return raw;
  if (!raw.value) return Result.err(new BotSupervisorBusy());
  const lease = leaseSchema.safeParse(raw.value);
  return lease.success
    ? Result.ok(lease.data)
    : Result.err(
        new BotSupervisorCoordinationFailed({
          operation: "acquire",
          detail: "Redis returned a malformed lease",
        }),
      );
}

async function renewLease(
  redis: SupervisorRedis,
  lease: Lease,
  stage: string,
): Promise<Result<void, BotSupervisorCoordinationFailed | BotSupervisorFenceLost>> {
  const renewed = await Result.tryPromise({
    try: () =>
      redis.eval(RENEW_MUTEX_SCRIPT, [BOT_SUPERVISOR_MUTEX_KEY], [lease.value, MUTEX_TTL_MS]),
    catch: coordinationFailure("renew"),
  });
  if (Result.isError(renewed)) return renewed;
  return Number(renewed.value) === 1
    ? Result.ok(undefined)
    : Result.err(new BotSupervisorFenceLost({ generation: lease.generation, stage }));
}

async function releaseLease(
  redis: SupervisorRedis,
  lease: Lease,
): Promise<Result<void, BotSupervisorCoordinationFailed | BotSupervisorFenceLost>> {
  const released = await Result.tryPromise({
    try: () => redis.eval(RELEASE_MUTEX_SCRIPT, [BOT_SUPERVISOR_MUTEX_KEY], [lease.value]),
    catch: coordinationFailure("release"),
  });
  if (Result.isError(released)) return released;
  return Number(released.value) === 1
    ? Result.ok(undefined)
    : Result.err(new BotSupervisorFenceLost({ generation: lease.generation, stage: "release" }));
}

async function commitGeneration(
  redis: SupervisorRedis,
  lease: Lease,
  previous: ActiveBotGeneration | undefined,
  next: ActiveBotGeneration,
): Promise<
  Result<
    void,
    BotSupervisorCoordinationFailed | BotSupervisorFenceLost | InvalidBotActiveGeneration
  >
> {
  const result = await Result.tryPromise({
    try: () =>
      redis.eval(
        COMMIT_GENERATION_SCRIPT,
        [BOT_SUPERVISOR_MUTEX_KEY, BOT_ACTIVE_GENERATION_KEY],
        [
          lease.value,
          previous === undefined ? "" : String(previous.generation),
          previous?.sandboxName ?? "",
          JSON.stringify(next),
          lease.generation,
        ],
      ),
    catch: coordinationFailure("commit"),
  });
  if (Result.isError(result)) return result;
  const committed = Number(result.value);
  if (committed === 1) return Result.ok(undefined);
  if (committed === -1) {
    return Result.err(
      new BotSupervisorFenceLost({ generation: lease.generation, stage: "commit" }),
    );
  }
  return Result.err(
    new InvalidBotActiveGeneration(
      committed === -2
        ? "new generation did not advance the fencing token"
        : "active generation changed while the candidate was starting",
    ),
  );
}

async function inspectActive(
  client: SandboxApi,
  active: ActiveBotGeneration,
): Promise<Result<SdkSandbox | undefined, BotSandboxOperationFailed>> {
  const inspected = await Result.tryPromise(() =>
    client.get({ name: active.sandboxName, resume: false }),
  );
  if (Result.isOk(inspected)) return Result.ok(inspected.value);
  if (client.hasStatus(inspected.error.cause, 404)) return Result.ok(undefined);
  return Result.err(
    new BotSandboxOperationFailed({
      operation: "inspect-active",
      sandboxName: active.sandboxName,
      detail: messageOf(inspected.error.cause),
    }),
  );
}

/** Detect secret rotations without storing the secrets in the generation record. */
function environmentFingerprint(botEnv: Readonly<Record<string, string>>): string {
  const canonical = Object.keys(botEnv)
    .sort()
    .map((key) => `${key}=${botEnv[key] ?? ""}`)
    .join("\n");
  return createHash("sha256").update(canonical).digest("hex");
}

function sandboxMatches(
  sandbox: SdkSandbox,
  active: ActiveBotGeneration,
  desiredImage: string,
  desiredDigest: string,
  desiredEnvFingerprint: string,
): boolean {
  return (
    sandbox.name === active.sandboxName &&
    sandbox.status === "running" &&
    !sandbox.persistent &&
    sandbox.vcpus === 1 &&
    active.image === desiredImage &&
    immutableImageDigest(sandbox.image ?? "") === desiredDigest &&
    active.envFingerprint === desiredEnvFingerprint
  );
}

async function terminateSandbox(
  client: SandboxApi,
  sandbox: SdkSandbox,
  commandId: string | undefined,
): Promise<readonly string[]> {
  const issues: string[] = [];
  if (commandId !== undefined) {
    const signaled = await Result.tryPromise(async () => {
      const command = await sandbox.getCommand(commandId);
      await command.kill("SIGTERM", {
        abortSignal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
      });
      return command;
    });
    // An unhealthy process can exit before the supervisor sends SIGTERM.
    if (Result.isError(signaled)) {
      const { cause } = signaled.error;
      if (!client.hasStatus(cause, 404))
        issues.push(`SIGTERM ${sandbox.name}: ${messageOf(cause)}`);
    } else {
      const drained = await Result.tryPromise(() =>
        signaled.value.wait({ signal: AbortSignal.timeout(DRAIN_TIMEOUT_MS) }),
      );
      if (Result.isError(drained)) {
        const { cause } = drained.error;
        if (!(cause instanceof DOMException && cause.name === "TimeoutError")) {
          issues.push(`drain ${sandbox.name}: ${messageOf(cause)}`);
        }
      }
    }
  }

  const stopped = await Result.tryPromise(() =>
    sandbox.stop({ signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS) }),
  );
  if (Result.isError(stopped) && !client.hasStatus(stopped.error.cause, 410)) {
    issues.push(`stop ${sandbox.name}: ${messageOf(stopped.error.cause)}`);
  }
  const deleted = await Result.tryPromise(() =>
    sandbox.delete({ signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS) }),
  );
  if (Result.isError(deleted) && !client.hasStatus(deleted.error.cause, 404)) {
    issues.push(`delete ${sandbox.name}: ${messageOf(deleted.error.cause)}`);
  }
  return issues;
}

async function sweepOrphans(
  client: SandboxApi,
  activeName: string,
  maximumGeneration: number,
): Promise<Result<void, BotSandboxOperationFailed | BotSandboxCleanupFailed>> {
  const issues: string[] = [];
  const sweep = await Result.tryPromise({
    try: async () => {
      const listed = await client.list({ tags: { ...LIST_FILTER_TAG } });
      for await (const entry of listed) {
        if (entry.name === activeName || !isManaged(entry.tags)) continue;
        const generationTag = entry.tags?.["generation"];
        if (!withinFence(generationTag, maximumGeneration)) continue;
        const inspected = await Result.tryPromise(() =>
          client.get({ name: entry.name, resume: false }),
        );
        if (Result.isError(inspected)) {
          const { cause } = inspected.error;
          if (!client.hasStatus(cause, 404))
            issues.push(`inspect orphan ${entry.name}: ${messageOf(cause)}`);
          continue;
        }
        // The name could point to a different sandbox since the list request.
        const orphan = inspected.value;
        if (!isManaged(orphan.tags) || orphan.tags?.["generation"] !== generationTag) {
          issues.push(`ownership or generation changed for ${entry.name}`);
          continue;
        }
        issues.push(...(await terminateSandbox(client, orphan, undefined)));
      }
    },
    catch: (cause) =>
      new BotSandboxOperationFailed({
        operation: "list-orphans",
        detail: messageOf(cause),
      }),
  });
  if (Result.isError(sweep)) return sweep;
  return issues.length === 0
    ? Result.ok(undefined)
    : Result.err(new BotSandboxCleanupFailed(issues));
}

/** Reconcile one sandbox per lease. Always attempt release, even after an SDK failure. */
export function createBotSandboxSupervisor(deps: BotSandboxSupervisorDeps): BotSandboxSupervisor {
  return {
    ensure: async () => {
      const validated = validateConfig(deps);
      if (Result.isError(validated)) return validated;
      const config = validated.value;
      // Only deployments that run the supervisor need the Sandbox SDK.
      const loaded = await Result.tryPromise({
        try: () => import("@vercel/sandbox"),
        catch: (cause) =>
          new BotSandboxOperationFailed({
            operation: "reconcile",
            detail: `could not load Sandbox SDK: ${messageOf(cause)}`,
          }),
      });
      if (Result.isError(loaded)) return loaded;
      const client = createSandboxApi(loaded.value, config.credentials);

      const owner = Result.try({
        try: () => crypto.randomUUID(),
        catch: (cause) =>
          new BotSandboxOperationFailed({
            operation: "reconcile",
            detail: `could not create supervisor identity: ${messageOf(cause)}`,
          }),
      });
      if (Result.isError(owner)) return owner;
      const acquired = await acquireLease(deps.redis, owner.value);
      if (Result.isError(acquired)) return acquired;
      const lease = acquired.value;
      const result = await Result.tryPromise({
        try: () => reconcile({ redis: deps.redis, lease, config, client }),
        catch: (cause) =>
          new BotSandboxOperationFailed({
            operation: "reconcile",
            detail: messageOf(cause),
          }),
      });
      const released = await releaseLease(deps.redis, lease);
      return Result.isError(released) ? released : Result.flatten(result);
    },
  };
}

interface ReconcileInput {
  readonly redis: SupervisorRedis;
  readonly lease: Lease;
  readonly config: ValidatedConfig;
  readonly client: SandboxApi;
}

interface PreviousGeneration {
  readonly record: ActiveBotGeneration | undefined;
  readonly sandbox: SdkSandbox | undefined;
}

interface CreatedCandidate {
  readonly requestedName: string;
  readonly sandbox: SdkSandbox;
}

interface ReadyCandidate {
  readonly sandbox: SdkSandbox;
  readonly command: SdkBotCommand;
  readonly healthUrl: string;
  readonly expiresAt: Date;
}

async function inspectPrevious(
  input: ReconcileInput,
): Promise<Result<PreviousGeneration, BotSandboxSupervisorError>> {
  const active = await readActiveBotGeneration(input.redis);
  if (Result.isError(active)) return active;
  if (active.value === undefined) {
    return Result.ok({ record: undefined, sandbox: undefined });
  }
  const sandbox = await inspectActive(input.client, active.value);
  return Result.isError(sandbox)
    ? sandbox
    : Result.ok({ record: active.value, sandbox: sandbox.value });
}

async function useHealthyActive(
  input: ReconcileInput,
  previous: PreviousGeneration,
): Promise<
  Result<
    Extract<BotSandboxSupervisorOutcome, { status: "healthy" }> | undefined,
    BotSandboxSupervisorError
  >
> {
  const { record, sandbox } = previous;
  if (
    record === undefined ||
    sandbox === undefined ||
    !sandboxMatches(
      sandbox,
      record,
      input.config.image,
      input.config.imageDigest,
      environmentFingerprint(input.config.env),
    )
  ) {
    return Result.ok(undefined);
  }
  const remainingMs = (sandbox.expiresAt?.getTime() ?? 0) - Date.now();
  if (!Number.isFinite(remainingMs) || remainingMs <= BOT_SANDBOX_REFRESH_WINDOW_MS) {
    return Result.ok(undefined);
  }

  const healthUrl = healthUrlFor(sandbox, input.config.port);
  if (Result.isError(healthUrl)) return healthUrl;
  // Replace a stale Redis endpoint even if the inspected sandbox still answers.
  if (record.healthUrl !== healthUrl.value) return Result.ok(undefined);

  const health = await checkHealth(healthUrl.value);
  if (!health.ready) return Result.ok(undefined);

  const renewed = await renewLease(input.redis, input.lease, "before orphan sweep");
  if (Result.isError(renewed)) return renewed;
  const swept = await sweepOrphans(input.client, record.sandboxName, input.lease.generation);
  return Result.isError(swept)
    ? swept
    : Result.ok({ status: "healthy", active: record, remainingMs });
}

async function cleanupUnhealthyCandidate(
  client: SandboxApi,
  sandbox: SdkSandbox,
  detail: string,
  commandId?: string,
): Promise<Result<never, BotSandboxUnhealthy>> {
  const cleanupIssues = await terminateSandbox(client, sandbox, commandId);
  return Result.err(new BotSandboxUnhealthy({ sandboxName: sandbox.name, detail, cleanupIssues }));
}

async function createCandidate(
  input: ReconcileInput,
): Promise<Result<CreatedCandidate, BotSandboxSupervisorError>> {
  const renewed = await renewLease(input.redis, input.lease, "before candidate creation");
  if (Result.isError(renewed)) return renewed;

  const suffix = Result.try({
    try: () => crypto.randomUUID().replaceAll("-", "").toLowerCase(),
    catch: (cause) =>
      new BotSandboxOperationFailed({
        operation: "create-candidate",
        detail: messageOf(cause),
      }),
  });
  if (Result.isError(suffix)) return suffix;
  if (!/^[a-f0-9]{32}$/u.test(suffix.value)) {
    return Result.err(
      new BotSandboxOperationFailed({
        operation: "create-candidate",
        detail: "randomUUID returned an invalid UUID",
      }),
    );
  }
  const name = `wack-bot-${suffix.value.slice(0, 20)}`;
  const created = await Result.tryPromise({
    try: () =>
      input.client.create({
        name,
        image: input.config.image,
        ports: [input.config.port],
        timeout: BOT_SANDBOX_TIMEOUT_MS,
        resources: { vcpus: 1 },
        persistent: false,
        env: { ...input.config.env },
        tags: { ...MANAGED_TAGS, generation: String(input.lease.generation) },
      }),
    catch: (cause) =>
      new BotSandboxOperationFailed({
        operation: "create-candidate",
        sandboxName: name,
        detail: messageOf(cause),
      }),
  });
  return Result.isError(created)
    ? created
    : Result.ok({ requestedName: name, sandbox: created.value });
}

async function waitForCandidateHealth(
  input: ReconcileInput,
  sandboxName: string,
  healthUrl: string,
): Promise<Result<void, BotSandboxSupervisorError>> {
  const deadline = Date.now() + HEALTH_READY_TIMEOUT_MS;
  let lastHealth = "health check was not attempted";
  do {
    const renewed = await renewLease(input.redis, input.lease, "candidate health polling");
    if (Result.isError(renewed)) return renewed;

    const health = await checkHealth(healthUrl);
    lastHealth = health.detail;
    if (health.ready) return Result.ok(undefined);
    const remaining = deadline - Date.now();
    if (remaining > 0) await sleep(Math.min(HEALTH_POLL_INTERVAL_MS, remaining));
  } while (Date.now() < deadline);

  return Result.err(new BotSandboxUnhealthy({ sandboxName, detail: lastHealth }));
}

async function startCandidate(
  input: ReconcileInput,
  created: CreatedCandidate,
): Promise<Result<ReadyCandidate, BotSandboxSupervisorError>> {
  const candidate = created.sandbox;
  const renewed = await renewLease(input.redis, input.lease, "after candidate creation");
  if (Result.isError(renewed)) {
    await terminateSandbox(input.client, candidate, undefined);
    return renewed;
  }

  const expiresAt = candidate.expiresAt;
  if (
    candidate.name !== created.requestedName ||
    candidate.status !== "running" ||
    candidate.persistent ||
    candidate.vcpus !== 1 ||
    immutableImageDigest(candidate.image ?? "") !== input.config.imageDigest ||
    expiresAt === undefined ||
    !Number.isFinite(expiresAt.getTime())
  ) {
    return cleanupUnhealthyCandidate(
      input.client,
      candidate,
      "Vercel returned candidate metadata that did not match the request",
    );
  }

  // The package start script owns Bun preload flags.
  const started = await Result.tryPromise(() =>
    candidate.runCommand({
      cmd: "bun",
      args: ["run", "start"],
      cwd: "/app/packages/bot",
      detached: true,
    }),
  );
  if (Result.isError(started)) {
    return cleanupUnhealthyCandidate(
      input.client,
      candidate,
      `could not start bot command: ${messageOf(started.error.cause)}`,
    );
  }
  const command = started.value;
  const endpoint = healthUrlFor(candidate, input.config.port);
  if (Result.isError(endpoint)) {
    return cleanupUnhealthyCandidate(input.client, candidate, endpoint.error.detail, command.cmdId);
  }
  const healthUrl = endpoint.value;
  const ready = await waitForCandidateHealth(input, candidate.name, healthUrl);
  if (Result.isError(ready)) {
    if (BotSandboxUnhealthy.is(ready.error)) {
      return cleanupUnhealthyCandidate(input.client, candidate, ready.error.detail, command.cmdId);
    }
    await terminateSandbox(input.client, candidate, command.cmdId);
    return ready;
  }
  return Result.ok({ sandbox: candidate, command, healthUrl, expiresAt });
}

async function activateCandidate(
  input: ReconcileInput,
  previous: PreviousGeneration,
  candidate: ReadyCandidate,
): Promise<Result<BotSandboxSupervisorOutcome, BotSandboxSupervisorError>> {
  const renewed = await renewLease(input.redis, input.lease, "before generation commit");
  if (Result.isError(renewed)) {
    await terminateSandbox(input.client, candidate.sandbox, candidate.command.cmdId);
    return renewed;
  }

  const next: ActiveBotGeneration = {
    version: 1,
    generation: input.lease.generation,
    sandboxName: candidate.sandbox.name,
    commandId: candidate.command.cmdId,
    image: input.config.image,
    healthUrl: candidate.healthUrl,
    activatedAt: new Date().toISOString(),
    expiresAt: candidate.expiresAt.toISOString(),
    envFingerprint: environmentFingerprint(input.config.env),
  };
  const committed = await commitGeneration(input.redis, input.lease, previous.record, next);
  if (Result.isError(committed)) {
    await terminateSandbox(input.client, candidate.sandbox, candidate.command.cmdId);
    return committed;
  }

  const cleanupIssues: string[] = [];
  if (previous.sandbox !== undefined && previous.sandbox.name !== candidate.sandbox.name) {
    cleanupIssues.push(
      ...(await terminateSandbox(input.client, previous.sandbox, previous.record?.commandId)),
    );
  }
  const swept = await sweepOrphans(input.client, candidate.sandbox.name, input.lease.generation);
  if (Result.isError(swept)) cleanupIssues.push(swept.error.message);
  if (cleanupIssues.length > 0) {
    return Result.err(new BotSandboxCleanupFailed(cleanupIssues));
  }
  const outcome = { status: "replaced", active: next } as const;
  return Result.ok(
    previous.record === undefined
      ? outcome
      : { ...outcome, previousSandboxName: previous.record.sandboxName },
  );
}

async function reconcile(
  input: ReconcileInput,
): Promise<Result<BotSandboxSupervisorOutcome, BotSandboxSupervisorError>> {
  const previous = await inspectPrevious(input);
  if (Result.isError(previous)) return previous;
  const healthy = await useHealthyActive(input, previous.value);
  if (Result.isError(healthy)) return healthy;
  if (healthy.value !== undefined) return Result.ok(healthy.value);

  const created = await createCandidate(input);
  if (Result.isError(created)) return created;
  const ready = await startCandidate(input, created.value);
  return Result.isError(ready) ? ready : activateCandidate(input, previous.value, ready.value);
}
