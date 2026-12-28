/** Release the gateway, HTTP server and Redis locks before the host stops the process. */

import { Result } from "better-result";

const handlers: { name: string; run: () => Promise<void> | void }[] = [];

let shuttingDown = false;

/** Register cleanup after startup so each resource stops before its dependencies. */
export function onShutdown(name: string, run: () => Promise<void> | void): void {
  handlers.push({ name, run });
}

/**
 * Drain handlers once, newest first. A failure must leave later handlers free to run.
 * The caller uses the names of failed handlers to select the exit code.
 */
export async function shutdown(reason: string): Promise<readonly string[]> {
  if (shuttingDown) return [];
  shuttingDown = true;

  const failed: string[] = [];
  for (const handler of [...handlers].reverse()) {
    const outcome = await Result.tryPromise(async () => handler.run());
    if (Result.isError(outcome)) {
      failed.push(handler.name);
      console.error(`shutdown handler "${handler.name}" failed during ${reason}`, outcome.error);
    }
  }
  return failed;
}

/**
 * Keep the drain deadline below the host's shutdown timeout.
 * Duplicate signals share the first shutdown so they cannot cut cleanup short.
 */
export function installSignalHandlers(graceMs = 20_000): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (shuttingDown) return;
      void (async () => {
        const timer = setTimeout(() => {
          console.error(`shutdown exceeded ${graceMs}ms after ${signal}; exiting anyway`);
          process.exit(1);
        }, graceMs);
        timer.unref();

        const failed = await shutdown(signal);
        clearTimeout(timer);
        if (failed.length > 0) process.exit(1);
        process.exit(0);
      })();
    });
  }
}
