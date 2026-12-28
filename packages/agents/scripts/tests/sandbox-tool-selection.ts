/** @fileoverview Load Eve definitions with real environment validation in an isolated Bun process. */
import assert from "node:assert/strict";
import { join } from "node:path";

import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import { wireNull } from "@repo/shared/json";
import { panic, Result } from "better-result";
import type { SessionAuthContext } from "eve/context";
import { emptySessionView } from "eve/events";
import type { DynamicContext } from "eve/tools";

import {
  dynamicEvaluate,
  isDynamicSentinel,
} from "../../node_modules/eve/dist/src/dynamic/definition.js";
import { isDisabledToolSentinel } from "../../node_modules/eve/dist/src/tools/definition.js";
import { isWorkflowToolDefinition } from "../../node_modules/eve/dist/src/tools/workflow-definition.js";

const root = join(import.meta.dir, "../../agent");
const directories = [
  "",
  ...Array.from(new Bun.Glob("subagents/*/agent.ts").scanSync({ cwd: root }), (path) =>
    path.slice(0, -"agent.ts".length),
  ),
];

function member(memberRoles: readonly string[]): SessionAuthContext {
  return {
    principalId: "100000000000000001",
    principalType: "user",
    authenticator: "discord",
    attributes: { guildId: DISCORD_GUILD_ID, role: "admin", memberRoles },
  };
}

const admin = member([DISCORD_IDS.roles.ADMIN]);
const organizer = member([DISCORD_IDS.roles.ORGANIZER]);

function context(
  current: SessionAuthContext | null,
  steeredBy: readonly SessionAuthContext[] = [],
): DynamicContext {
  return {
    session: { id: "workspace-test", auth: { current, initiator: admin, steeredBy } },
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

for (const directory of directories) {
  for (const slot of ["bash", "write_file", "edit_file"]) {
    const path = join(root, directory, "tools", `${slot}.ts`);
    const result = await Result.tryPromise(() => import(path));
    if (Result.isError(result)) panic(`Cannot load ${path}`, result.error);
    const tool = result.value.default;
    if (slot === "edit_file") {
      assert.ok(isDisabledToolSentinel(tool), path);
      continue;
    }
    assert.ok(isDynamicSentinel(tool), path);
    const discover = dynamicEvaluate(tool);
    assert.equal(await discover(context(admin, [member([])])), wireNull, path);
    assert.ok(isWorkflowToolDefinition(await discover(context(organizer, [admin]))), path);
    for (const identity of [
      wireNull,
      member([]),
      { ...admin, authenticator: "other" },
      { ...admin, principalType: "service" },
      { ...admin, attributes: {} },
      { ...admin, attributes: { ...admin.attributes, memberRoles: DISCORD_IDS.roles.ADMIN } },
      { ...admin, principalId: "" },
      { ...admin, attributes: { ...admin.attributes, guildId: "other" } },
    ]) {
      assert.equal(await discover(context(identity)), wireNull, path);
    }
    for (const identity of [organizer, admin]) {
      assert.ok(isWorkflowToolDefinition(await discover(context(identity))), path);
    }
  }
}
console.log(directories.length);
