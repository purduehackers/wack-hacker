/** @fileoverview Discovery must not open storage or offer a shell to an unauthorized speaker. */

import { expect, test } from "bun:test";

import { panic } from "better-result";
import type { SessionAuthContext } from "eve/context";
import { emptySessionView } from "eve/events";
import type { DynamicContext } from "eve/tools";

import { getSandboxEnvironmentRuntime } from "../../../../node_modules/eve/dist/src/context/sandbox-environment.js";
import { dynamicEvaluate } from "../../../../node_modules/eve/dist/src/dynamic/definition.js";
import { environment } from "../../agent/sandbox.ts";
import bash from "../../agent/tools/bash.ts";
import writeFile from "../../agent/tools/write_file.ts";
import { discordAuth } from "../../lib/access.ts";
import { wireNull } from "../../lib/wire.ts";
import { organizer, pilot, usePolicyFixture } from "../policy-fixture.ts";

usePolicyFixture();

function context(
  current: SessionAuthContext | null,
  steeredBy: readonly SessionAuthContext[] = [],
): DynamicContext {
  return {
    session: { id: "workspace-test", auth: { current, initiator: organizer, steeredBy } },
    view: emptySessionView(),
    model: { id: "test" },
    channel: { kind: "channel:discord", metadata: {} },
    turn: wireNull,
    now: new Date(0),
    messages: async () => [],
    memo: async () => panic("Discovery must use the current delivery"),
    getSandbox: async () => panic("Discovery must not open a sandbox"),
  };
}

test("Eve skips the default VM and workspace prewarming", () => {
  const runtime = getSandboxEnvironmentRuntime(environment);
  expect(runtime.providerName).toBe("wack-durable-bash");
  expect(runtime.idleTimeoutMs).toBe(0);
  expect("onSessionIdle" in runtime.implementation).toBe(true);
});

test("both tools require a matching principal, an allowed workspace and durable storage", async () => {
  const member = discordAuth({ ...pilot, organizer: false });
  const prior = {
    TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
    TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN,
  };
  try {
    for (const select of [dynamicEvaluate(bash), dynamicEvaluate(writeFile)]) {
      process.env.TURSO_DATABASE_URL = "libsql://workspace.invalid";
      delete process.env.TURSO_AUTH_TOKEN;
      expect(await select(context(organizer))).toBe(wireNull);
      process.env.TURSO_AUTH_TOKEN = "fixture";
      expect(await select(context(organizer))).not.toBe(wireNull);
      expect(await select(context(member))).toBe(wireNull);
      expect(await select(context(wireNull))).toBe(wireNull);
      expect(await select(context(organizer, [member]))).toBe(wireNull);
      process.env.TURSO_DATABASE_URL = "file:/tmp/wack.db";
      expect(await select(context(organizer))).toBe(wireNull);
    }
    process.env.TURSO_DATABASE_URL = "libsql://workspace.invalid";
    process.env.ORGANIZER_CHANNEL_IDS = "";
    const project = context(member);
    const same = {
      ...project,
      session: { ...project.session, auth: { current: member, initiator: member } },
    };
    for (const select of [dynamicEvaluate(bash), dynamicEvaluate(writeFile)]) {
      process.env.WACK_CHANNEL_POLICY = "{}";
      expect(await select(same)).not.toBe(wireNull);
      process.env.WACK_CHANNEL_POLICY = JSON.stringify({
        [pilot.parent]: {
          environment: "project",
          memory: "project",
          initiative: "off",
          capabilities: ["public.create", "workspace.virtual"],
          cooldownSeconds: 0,
          dailyBudget: 0,
        },
      });
      expect(await select(same)).not.toBe(wireNull);
      expect(await select(project)).toBe(wireNull);
      expect(await select(context(organizer))).not.toBe(wireNull);
    }
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
