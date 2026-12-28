#!/usr/bin/env bun

/** @fileoverview Check the release artifact, verify the live bot or print the rollback image. */

import { Result, TaggedError } from "better-result";
import { $ } from "bun";
import { z } from "zod";

import { readActiveBotGeneration } from "../src/bot/generation.ts";
import { readyHealthReportSchema } from "../src/bot/health.ts";
import { redisEnv } from "../src/env/scripts.ts";
import { messageOf } from "../src/errors.ts";
import { vcrDigestImage } from "../src/formats.ts";
import { closeRedis, getRedis } from "../src/redis/client.ts";

class ReleaseCheckFailed extends TaggedError("ReleaseCheckFailed")<{ message: string }> {}

function failure(message: string) {
  return Result.err(new ReleaseCheckFailed({ message }));
}

function usage(): never {
  console.error(`usage:
  bun packages/shared/scripts/release-check.ts image <vcr-image@sha256:digest>
  bun packages/shared/scripts/release-check.ts smoke <vcr-image@sha256:digest>
  bun packages/shared/scripts/release-check.ts active`);
  process.exit(2);
}

async function checkImage(image: string) {
  const inspect = await $`docker buildx imagetools inspect ${image}`.quiet().nothrow();
  if (inspect.exitCode !== 0) {
    const reason = inspect.stderr.toString().trim() || `exit ${inspect.exitCode}`;
    return failure(`VCR did not serve the exact digest: ${reason}`);
  }
  const output = inspect.text();
  const digest = /^Digest:\s+(sha256:[a-f0-9]{64})$/mu.exec(output)?.[1];
  if (digest === undefined || !image.endsWith(`@${digest}`)) {
    return failure("registry inspection did not report the requested digest");
  }
  if (!/^\s*Platform:\s+linux\/amd64\s*$/mu.test(output)) {
    return failure("image index does not contain linux/amd64");
  }
  console.info(JSON.stringify({ ok: true, check: "vcr-image", image }));
  return Result.ok();
}

async function smoke(expectedImage: string) {
  const generation = await readActiveBotGeneration(getRedis(redisEnv()));
  if (Result.isError(generation)) return generation;
  const active = generation.value;
  if (active === undefined) return failure("active bot generation is missing");
  if (active.image !== expectedImage) {
    return failure(`active image mismatch: expected ${expectedImage}, received ${active.image}`);
  }
  if (Date.parse(active.expiresAt) <= Date.now()) {
    return failure(`active sandbox ${active.sandboxName} is already expired`);
  }

  const response = await Result.tryPromise({
    try: () =>
      fetch(active.healthUrl, {
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      }),
    catch: (cause) =>
      new ReleaseCheckFailed({ message: `bot health request failed: ${messageOf(cause)}` }),
  });
  if (Result.isError(response)) return response;
  if (!response.value.ok) return failure(`bot health returned ${response.value.status}`);
  const parsedHealth = await Result.tryPromise({
    try: async () => readyHealthReportSchema.safeParse(await response.value.json()),
    catch: (cause) =>
      new ReleaseCheckFailed({ message: `invalid bot health response: ${messageOf(cause)}` }),
  });
  if (Result.isError(parsedHealth)) return parsedHealth;
  if (!parsedHealth.value.success) {
    return failure(
      `bot health payload is invalid or not ready:\n${z.prettifyError(parsedHealth.value.error)}`,
    );
  }
  const health = parsedHealth.value.data;
  console.info(
    JSON.stringify({
      ok: true,
      check: "production-smoke",
      generation: active.generation,
      sandboxName: active.sandboxName,
      image: active.image,
      websocketPingMs: health.websocketPingMs,
      uptimeSeconds: health.uptimeSeconds,
    }),
  );
  return Result.ok();
}

async function run() {
  const [command, imageArgument, ...extra] = process.argv.slice(2);
  if (extra.length > 0 || (command !== "image" && command !== "smoke" && command !== "active")) {
    usage();
  }
  if (command === "active") {
    if (imageArgument !== undefined) usage();
    const active = await readActiveBotGeneration(getRedis(redisEnv()));
    if (Result.isError(active)) return active;
    // The first promotion into an empty environment has no rollback image.
    console.info(active.value?.image ?? "unknown");
    return Result.ok();
  }
  const image = vcrDigestImage.safeParse(imageArgument);
  if (!image.success) {
    return failure(
      "image must be a lowercase vcr.vercel.com repository followed by @sha256:<64 lowercase hex>",
    );
  }
  return command === "image" ? checkImage(image.data) : smoke(image.data);
}

try {
  const result = await run();
  if (result.isErr()) {
    console.error(result.error.message);
    process.exitCode = 1;
  }
} finally {
  await closeRedis();
}
