/** @fileoverview The Eve tools and the gateway share the public calendar reader and its source checks. */
import { Result, TaggedError } from "better-result";
import { z } from "zod";

export const published = z.object({
  eventType: z.literal("hack-night"),
  name: z.string().min(1).max(250),
  slug: z.string().regex(/^[a-z0-9.-]{1,150}$/u),
  start: z.iso.datetime({ offset: true }),
  published: z.literal(true),
});
const website = "https://events.purduehackers.com";
const event = published.extend({
  slug: published.shape.slug.refine((value) => value !== "." && value !== ".."),
  location_name: z.string().max(250).nullish(),
});
const feed = z.object({ docs: z.tuple([event]) });
export type ReadFeed = (url: string, options: RequestInit) => Promise<Response>;
/** Provider failures may contain private headers or records. */
export class EventUnavailable extends TaggedError("EventUnavailable") {}

function endpoint(now: Date) {
  const params = new URLSearchParams({
    limit: "1",
    depth: "0",
    sort: "start",
    "where[start][greater_than]": now.toISOString(),
    "where[eventType][equals]": "hack-night",
  });
  for (const key of Object.keys(event.shape)) params.set("select[" + key + "]", "true");
  return website + "/api/events?" + params;
}

/** Both event endpoints can return compressed errors. Limit bytes before parsing any records. */
export async function eventFeed(response: Response, limit: number): Promise<unknown> {
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  ) {
    await response.body?.cancel();
    return {};
  }
  const bytes: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) return {};
    bytes.push(chunk);
  }
  const data = Result.try((): unknown => JSON.parse(Buffer.concat(bytes).toString("utf8")));
  return Result.isOk(data) ? data.value : {};
}

/** Check publication and the start time again before a record leaves the website reader. */
export async function publishedNight(now: Date, signal: AbortSignal, read: ReadFeed = fetch) {
  if (signal.aborted) return Result.err(new EventUnavailable());
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  const response = await Result.tryPromise(async () => {
    const result = await read(endpoint(now), {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: timeout,
    });
    return eventFeed(result, 8000);
  });
  if (Result.isError(response)) return Result.err(new EventUnavailable());
  const next = feed.safeParse(response.value).data?.docs[0];
  if (!next || Date.parse(next.start) <= now.getTime() || timeout.aborted)
    return Result.err(new EventUnavailable());
  return Result.ok({ ...next, source: website + "/events/hack-night/" + next.slug });
}
