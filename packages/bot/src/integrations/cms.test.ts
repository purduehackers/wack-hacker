/** Exercise Payload gallery updates and media queries with an offline transport. */

import { expect, test } from "bun:test";

import { createCmsClient, lumaUrl, MediaSource } from "./cms.ts";
import type { CmsDeps } from "./cms.ts";

function withResponses(...responses: Response[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const request: CmsDeps["request"] = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(
      responses.shift() ?? new Response("Unexpected request", { status: 500 }),
    );
  };
  return { client: createCmsClient({ apiKey: "test-key", request }), calls };
}

test("concurrent gallery updates preserve row IDs and use the previous write", async () => {
  const before = { id: 1, images: [{ id: "row", image: { id: 5 } }] };
  const appended = { id: 1, images: [{ id: "row", image: 5 }, { image: "7" }] };
  const after = { id: 1, images: [{ image: "7" }] };
  const { client, calls } = withResponses(
    Response.json(before),
    Response.json({ doc: appended }),
    Response.json(appended),
    Response.json({ doc: after }),
  );
  const [attached, detached] = await Promise.all([
    client.attachImages(1, ["5", "7"]),
    client.detachImages("1", [5]),
  ]);
  expect(attached).toMatchObject({ status: "ok", value: 1 });
  expect(detached).toMatchObject({ status: "ok", value: 1 });
  expect(calls.map(({ init }) => init.method ?? "GET")).toEqual(["GET", "PATCH", "GET", "PATCH"]);
  expect(calls[1]?.init.body).toBe(JSON.stringify({ images: appended.images }));
  expect(calls[3]?.init.body).toBe(JSON.stringify({ images: after.images }));
});

test("a failed afterChange hook can report a committed gallery update as forbidden", async () => {
  const { client, calls } = withResponses(
    Response.json({ id: 1 }),
    new Response("hook failed", { status: 403 }),
    Response.json({ id: 1, images: [{ image: 2 }] }),
  );
  expect(await client.attachImages(1, ["2"])).toMatchObject({ status: "ok", value: 1 });
  expect(calls).toHaveLength(3);
});

test("a genuine permission failure survives gallery verification", async () => {
  const { client } = withResponses(
    Response.json({ id: 1, images: [{ image: 2 }] }),
    new Response("forbidden", { status: 403 }),
    Response.json({ id: 1, images: [{ image: 2 }] }),
  );
  expect(await client.detachImages(1, [2])).toMatchObject({
    status: "error",
    error: { status: 403, detail: "forbidden" },
  });
});

test("media deletion requires the source, batch, and Discord message", async () => {
  const { client, calls } = withResponses(Response.json({ docs: [{ id: 7 }] }));
  const result = await client.deleteImagesForMessage(
    { source: MediaSource.Drop, batchId: "a&b" },
    "42",
  );
  expect(result).toMatchObject({ status: "ok", value: [{ id: 7 }] });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.init.method).toBe("DELETE");
  const url = URL.parse(calls[0]?.url ?? "");
  expect(url?.searchParams.get("where[source][equals]")).toBe("discord-drop");
  expect(url?.searchParams.get("where[batchId][equals]")).toBe("a&b");
  expect(url?.searchParams.get("where[discordMessageId][equals]")).toBe("42");
});

test("autocomplete skips missing slugs and stops at the final page", async () => {
  const { client, calls } = withResponses(
    Response.json({ docs: [{ id: 1 }, { id: 2, slug: "go" }], totalPages: 2 }),
    Response.json({
      docs: [{ id: 3, slug: "next", name: "Next", published: false }],
      totalPages: 2,
    }),
  );
  const signal = new AbortController().signal;
  expect(await client.listEvents(signal)).toMatchObject({
    status: "ok",
    value: [
      { id: 2, slug: "go", name: "go" },
      { id: 3, slug: "next", name: "Next", published: false },
    ],
  });
  expect(calls).toHaveLength(2);
  expect(calls[1]?.init.signal).toBe(signal);
  expect(calls[1]?.url).toContain("page=2");
});

test("invalid JSON is distinct from an absent event", async () => {
  const { client } = withResponses(
    new Response("bad JSON"),
    Response.json({ docs: [], totalPages: 0 }),
  );
  expect(await client.findEventBySlug("one")).toMatchObject({
    status: "error",
    error: { status: 502 },
  });
  expect(await client.findEventBySlug("two")).toMatchObject({ status: "ok", value: undefined });
});

test("RSVP links allow HTTP and HTTPS on Luma domains only", () => {
  expect(lumaUrl(" https://Luma.com ")).toBe("https://luma.com/");
  expect(lumaUrl("http://events.lu.ma/test")).toBe("http://events.lu.ma/test");
  expect(lumaUrl("https://notluma.com/test")).toBeUndefined();
  expect(lumaUrl("https://luma.com.example.com")).toBeUndefined();
  expect(lumaUrl("ftp://lu.ma/test")).toBeUndefined();
  expect(lumaUrl("invalid")).toBeUndefined();
});
