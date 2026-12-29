/** @fileoverview Only the agent holds database credentials. Never log an upstream DM body. */

import type { Reporter } from "@repo/shared/result/observe";
import {
  welcomeAnswer,
  type WelcomeChat,
  type WelcomeForget,
  type WelcomePrune,
  type WelcomeRecord,
} from "@repo/shared/welcome";
import { WIRE_ROUTES } from "@repo/shared/wire";
import { Result } from "better-result";

type Send = (url: URL, options: RequestInit) => Promise<Response>;
type Write = WelcomeRecord | WelcomeForget | WelcomePrune;

interface AgentOptions {
  send?: Send;
  /** Delay before each retry. A rejected request is never retried. */
  backoff?: readonly number[];
}

function retryable(response: Result<Response, unknown>) {
  if (Result.isError(response)) return true;
  return response.value.status === 429 || response.value.status >= 500;
}

/** A retry carries the same turn ID. Only writes are idempotent. */
export function welcomeAgent(
  base: string,
  secret: string,
  reporter: Reporter,
  { send = fetch, backoff = [250, 1000] }: AgentOptions = {},
) {
  function post(event: WelcomeChat | Write) {
    return Result.tryPromise(() =>
      send(new URL(WIRE_ROUTES.welcome, base), {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(event.kind === "chat" ? 20_000 : 5000),
      }),
    );
  }
  async function write(event: Write) {
    for (let attempt = 0; ; attempt++) {
      const response = await post(event);
      if (Result.isOk(response) && response.value.ok) return;
      const delay = backoff[attempt];
      if (delay === undefined || !retryable(response)) break;
      await Bun.sleep(delay);
    }
    reporter.emit({ op: `welcome.${event.kind}`, status: "error" });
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
    record: (event: WelcomeRecord) => write(event),
    forget: (session: string) => write({ kind: "forget", session }),
    prune: () => write({ kind: "prune" }),
  };
}

export type WelcomeAgent = ReturnType<typeof welcomeAgent>;
