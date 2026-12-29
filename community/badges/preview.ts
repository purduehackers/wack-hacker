/** @fileoverview Only Devver may exchange the Vercel share link for a private preview cookie. */
import { Result } from "better-result";

import { Transient } from "../../shared/core/errors.ts";

export const previewOrigin = "https://wack-devver-badges.vercel.app";
export const previewChannel = "1463772489380401310";
const archivePrefix = previewOrigin + "/api/admin/archive/";
const archiveKey =
  /^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/[a-f0-9]{64}$/u;

/** Only a batch ID and manifest digest may appear in the shared preview link. */
export function previewArchive(url: string) {
  return url.startsWith(archivePrefix) && archiveKey.test(url.slice(archivePrefix.length));
}

type Transport = (url: URL, init: RequestInit) => Promise<Response>;

/** Vercel sets its session cookie on the redirect. Never visit the redirect target. */
function sessionCookie(reply: Response) {
  const failure = new Transient({ operation: "authorize preview", detail: "No valid cookie" });
  const location = reply.headers.get("location");
  const target = location ? URL.parse(location, previewOrigin) : undefined;
  if (
    reply.status !== 307 ||
    reply.redirected ||
    (reply.url && URL.parse(reply.url)?.origin !== previewOrigin) ||
    target?.origin !== previewOrigin ||
    target.username ||
    target.password
  )
    return Result.err(failure);
  const matches = reply.headers.getSetCookie().filter((value) => value.startsWith("_vercel_jwt="));
  const cookie = matches.length === 1 ? matches[0]?.split(";")[0] : undefined;
  return cookie && /^_vercel_jwt=[a-z0-9._~%+/=-]+$/iu.test(cookie)
    ? Result.ok(cookie)
    : Result.err(failure);
}

/** Failed exchanges leave the submission untouched. The workshop still requires its own bearer. */
export function previewTransport(share: string, request: Transport = fetch): Transport {
  return async (url, init) => {
    if (
      url.origin !== previewOrigin ||
      init.method !== "POST" ||
      url.href !== previewOrigin + url.pathname ||
      !["/badges/status", "/badges/submit", "/badges/access"].includes(url.pathname)
    )
      return new Response("Invalid preview target", { status: 403 });
    const ready = URL.parse("/badges/ready", previewOrigin);
    if (!ready || !share.trim()) return new Response("Missing preview", { status: 403 });
    ready.searchParams.set("_vercel_share", share);
    const timeout = AbortSignal.timeout(5000);
    const response = await Result.tryPromise(() =>
      request(ready, {
        method: "GET",
        redirect: "manual",
        signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      }),
    );
    const cookie = response.andThen(sessionCookie);
    if (Result.isError(cookie) || cookie.value.includes(share) || init.signal?.aborted)
      return new Response("Preview unavailable", { status: 403 });
    const headers = new Headers(init.headers);
    headers.set("Cookie", cookie.value);
    return request(url, { ...init, headers, redirect: "error" });
  };
}
