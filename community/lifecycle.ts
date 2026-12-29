/** @fileoverview Discord listeners start work independently. Shutdown waits for admitted handlers. */
import { Result } from "better-result";

/** Stop new work before disconnecting from Discord. */
export class Tasks {
  readonly #closing = Promise.withResolvers<void>();
  readonly #active = new Set<Promise<unknown>>();
  #draining = false;
  #wake: (() => void) | undefined;

  get draining() {
    return this.#draining;
  }

  get shutdown() {
    return this.#closing.promise;
  }

  stop() {
    this.#draining = true;
    this.#closing.resolve();
    this.#wake?.();
  }

  /** A signal interrupts the heartbeat delay, leaving time to finish handlers. */
  async pause(ms: number) {
    if (this.#draining) return;
    const wake = Promise.withResolvers<void>();
    this.#wake = wake.resolve;
    const timer = setTimeout(wake.resolve, ms);
    await wake.promise;
    clearTimeout(timer);
    this.#wake = undefined;
  }

  async track(work: () => Promise<void>) {
    if (this.#draining) return;
    const task = Result.tryPromise(work);
    this.#active.add(task);
    const result = await task;
    this.#active.delete(task);
    if (Result.isError(result)) console.warn("Community handler failed");
  }

  /** Leave ten seconds of the daemon grace period for Discord and Redis cleanup. */
  async drain(timeoutMs = 20_000) {
    this.stop();
    const deadline = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => deadline.resolve(false), timeoutMs);
    const done = await Promise.race([Promise.allSettled(this.#active), deadline.promise]);
    clearTimeout(timer);
    return Array.isArray(done);
  }
}
