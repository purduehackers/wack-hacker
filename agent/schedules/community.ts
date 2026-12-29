/** @fileoverview The hosted Eve service uses Node. Only the Bun gateway opens a Redis socket. */
import { Result } from "better-result";
import { defineSchedule, isScheduleAuth } from "eve/schedules";
import { z } from "zod";

import { minute, tickKey, tickScope } from "../../shared/community-tick.ts";

const accepted = z.object({ result: z.literal("OK").nullable() });

/** Set one short-lived wakeup in the same Upstash store that the gateway polls. */
export async function publishMinute(now: number, send: typeof fetch = fetch) {
  const scope = tickScope();
  const url = URL.parse(process.env.KV_REST_API_URL ?? "");
  const token = process.env.KV_REST_API_TOKEN?.trim();
  if (
    !scope ||
    !token ||
    !url ||
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".upstash.io") ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    return false;
  const tick = { ...scope, at: minute(now) };
  const result = await Result.tryPromise(async () => {
    const response = await send(url, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(["SET", tickKey(tick), JSON.stringify(tick), "EX", 180, "NX"]),
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    return response.ok && accepted.safeParse(await response.json()).success;
  });
  return Result.isOk(result) && result.value;
}

export default defineSchedule({
  cron: "* * * * *",
  timezone: "America/Indiana/Indianapolis",
  async run({ appAuth }) {
    if (!isScheduleAuth(appAuth) || process.env.WACK_GATEWAY_ENABLED !== "1") return;
    if (!(await publishMinute(Date.now()))) console.warn("Community clock delivery failed");
  },
});
