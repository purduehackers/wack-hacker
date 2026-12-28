/** @fileoverview Only the agent holds database credentials. Never log an upstream DM body. */

import type { Reporter } from "@repo/shared/result/observe";
import { welcomeAnswer, type WelcomeChat, type WelcomeRecord } from "@repo/shared/welcome";
import { WIRE_ROUTES } from "@repo/shared/wire";
import { Result } from "better-result";

/** A retry carries the same turn ID. Only writes are idempotent. */
export function welcomeAgent(base: string, secret: string, reporter: Reporter) {
  function post(event: WelcomeChat | WelcomeRecord) {
    return Result.tryPromise(() =>
      fetch(new URL(WIRE_ROUTES.welcome, base), {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(event.kind === "chat" ? 20_000 : 5000),
      }),
    );
  }
  return {
    async answer(event: WelcomeChat) {
      const response = await post(event);
      if (Result.isOk(response) && response.value.ok) {
        const body = await Result.tryPromise(async (): Promise<unknown> => response.value.json());
        if (Result.isOk(body)) {
          const parsed = welcomeAnswer.safeParse(body.value);
          if (parsed.success) return parsed.data;
        }
      }
      reporter.emit({ op: "welcome.chat", status: "error" });
      return {
        reply: "i couldn’t read that just now. try again or tap a button below!!",
        choices: event.choices,
      };
    },
    async record(event: WelcomeRecord) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const response = await post(event);
        if (Result.isOk(response) && response.value.ok) return;
      }
      reporter.emit({ op: "welcome.record", status: "error" });
    },
  };
}

export type WelcomeAgent = ReturnType<typeof welcomeAgent>;
