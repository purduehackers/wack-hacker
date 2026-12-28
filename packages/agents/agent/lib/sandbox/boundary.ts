import type { Result } from "better-result";

/** Eve and just-bash consume promises and expect the original error on failure. */
export async function toSandbox<T, E>(result: Result<T, E>): Promise<T> {
  return new Promise<T>((resolve, reject) => result.match({ ok: resolve, err: reject }));
}
