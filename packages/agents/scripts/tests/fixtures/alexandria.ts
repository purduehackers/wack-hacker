/** @fileoverview Verify organizer-only discovery and archive requests using synthetic credentials. */
import { spyOn } from "bun:test";
import assert from "node:assert/strict";

import { DISCORD_IDS } from "@repo/shared/discord";
import { Result } from "better-result";

import { authFor } from "../../../agent/lib/discord/auth.ts";
import { isCoreToolVisible } from "../../../agent/lib/policy/core-tools.ts";
import { integrationSkills } from "../../../agent/skills/integrations.ts";
import { queryArchive } from "../../../agent/tools/alexandria.ts";
import { integrationTools } from "../../../agent/tools/integrations.ts";

const parent = "1300000000000000001";
const thread = "1300000000000000002";
const user = "1300000000000000003";
const organizer = DISCORD_IDS.roles.ORGANIZER;
function auth(roles: string[], destination = parent, content = "") {
  return authFor(
    { userId: user, username: "casey", nickname: "Casey", memberRoles: roles },
    {
      channelId: parent,
      messageId: "question",
      content,
      dispatchId: "test",
      renderChannelId: destination,
      threadId: destination === parent ? undefined : destination,
    },
  );
}
for (const roles of [[], [DISCORD_IDS.roles.ADMIN], [DISCORD_IDS.roles.HACK_BISHOP]]) {
  assert.equal(isCoreToolVisible("alexandria", auth(roles)), false);
}
for (const roles of [[organizer], [organizer, DISCORD_IDS.roles.ADMIN]]) {
  assert.ok(isCoreToolVisible("alexandria", auth(roles)));
  assert.ok(isCoreToolVisible("alexandria", auth(roles, thread)));
}
const current = auth([organizer]);
for (const change of [
  { source: "scheduled" },
  { guildId: parent },
  { approvalRequesterId: user },
]) {
  assert.equal(
    isCoreToolVisible("alexandria", {
      ...current,
      attributes: { ...current.attributes, ...change },
    }),
    false,
  );
}
const lookup = auth([organizer], thread, "Use Alexandria to find the original");
assert.ok(isCoreToolVisible("web_search", current));
assert.equal(isCoreToolVisible("web_search", lookup), false);
assert.ok(Object.keys(await integrationTools(current)).some((key) => key.startsWith("discord__")));
assert.ok(!Object.keys(await integrationTools(lookup)).some((key) => key.startsWith("discord__")));
assert.ok(!Object.keys(integrationSkills(lookup)).some((key) => key.startsWith("discord__")));

const transport = spyOn(globalThis, "fetch").mockRejectedValue(
  new Error("Unexpected network request"),
);
const signal = AbortSignal.timeout(5_000);
transport.mockResolvedValueOnce(Response.json({ result: "Cited " + "a".repeat(32) }));
const result = await queryArchive({ question: "What did we decide?" }, signal);
assert.ok(Result.isOk(result));
assert.deepEqual(result.value, { source: "Alexandria", result: "Cited [REDACTED]" });
assert.equal(
  transport.mock.calls[0]?.[1]?.body,
  JSON.stringify({
    action: "investigate",
    value: "What did we decide?",
    botId: "1300000000000000004",
  }),
);
transport.mockResolvedValueOnce(Response.json({ result: "invalid column" }));
const sql = await queryArchive({ sql: "select 1" }, signal);
assert.ok(Result.isOk(sql));
assert.deepEqual(sql.value, { ok: false, error: "invalid column" });
transport.mockResolvedValueOnce(Response.json({ result: 42 }));
assert.ok(Result.isError(await queryArchive({ question: "q" }, signal)));
transport.mockRestore();
