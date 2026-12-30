import { remindersEnabled, setReminders } from "@wack/commit-overflow/index.ts";
import { z } from "zod";

import { defineDomainTool } from "../lib/policy/domain-tools.ts";
import { toolContext } from "./context.ts";
export const get_notifications = defineDomainTool({
  description: "Check my Commit Overflow daily reminder preference.",
  input: z.strictObject({}),
  access: { risk: "read", minRole: "public" },
  requires: "REDIS_URL",
  async execute(_input, ctx) {
    const c = toolContext(ctx);
    if (c.isErr()) return c;
    const { redis, requester } = c.value;
    return { enabled: await remindersEnabled(redis, requester.id) };
  },
});
export const set_notifications = defineDomainTool({
  description: "Enable or mute my own daily Commit Overflow reminders.",
  input: z.strictObject({ enabled: z.boolean() }),
  access: { risk: "write", minRole: "public" },
  requires: "REDIS_URL",
  async execute({ enabled }, ctx) {
    const c = toolContext(ctx);
    if (c.isErr()) return c;
    const { redis, requester } = c.value;
    await setReminders(redis, requester.id, enabled);
    const actual = await remindersEnabled(redis, requester.id);
    return { ok: actual === enabled, enabled: actual };
  },
});
