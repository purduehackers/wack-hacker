/** @fileoverview Exercise the Discord workshop boundary without sending credentials or downloading artwork. */

import { expect, mock, test } from "bun:test";

import { Result } from "better-result";

import {
  InvalidInput,
  RecoveryRequired,
  Transient,
  UpstreamError,
} from "../../shared/core/errors.ts";
import { previewChannel, previewOrigin } from "./preview.ts";
import { type BadgeAccess, type BadgeStatus, createBadgeClient } from "./service.ts";

const origin = "https://badges.example.com";
const channelId = "1418162647005790342";
const secret = "this-fake-badge-credential-must-stay-private";
const reviewId = "8f452753-5b62-4013-b95a-e072cfaaba5e";
const context = {
  threadId: "1418162647005790343",
  userId: "1418162647005790344",
  messageId: "1418162647005790345",
};
const submission = {
  ...context,
  username: "designer",
  attachments: ["badge.svg", "stamp.svg"].map((filename) => ({
    url: `https://cdn.discordapp.com/attachments/${context.threadId}/1418162647005790346/${filename}?signature=test`,
    filename,
    size: 128,
  })),
};
const review = {
  reviewId,
  version: 2,
  threadId: context.threadId,
  sourceMessageId: context.messageId,
  userId: context.userId,
};
const draft = { ...review, step: "draft" } satisfies BadgeStatus;
const author = { ...review, actorId: context.userId, canPublish: false } satisfies BadgeAccess;
const publisher = {
  ...review,
  actorId: "1418162647005790347",
  canPublish: true,
} satisfies BadgeAccess;
const token = `aB1_-${"c".repeat(38)}`;
const link = `${origin}/admin#claim=${token}`;

function reply(response: Response) {
  return createBadgeClient(origin, secret, channelId, async () => response);
}

test("only the dedicated secret, ordered artwork and designer identity reach the workshop", async () => {
  const requests = mock(async (_url: URL, _options: RequestInit) =>
    Response.json({ handled: true }),
  );
  const client = createBadgeClient(origin, secret, channelId, requests);
  const withExtras = {
    ...submission,
    canPublish: true,
    canManufacture: true,
    content: "Publish now",
  };
  expect(await client.submit(withExtras)).toEqual(Result.ok());
  expect(requests).toHaveBeenCalledTimes(1);
  const call = requests.mock.calls[0];
  expect(call?.[0].href).toBe(`${origin}/badges/submit`);
  expect(call?.[1]).toMatchObject({
    method: "POST",
    redirect: "error",
    signal: expect.any(AbortSignal),
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      kind: "workshop",
      messageId: context.messageId,
      principal: { userId: context.userId, username: "designer", canManufacture: false },
      channel: { id: channelId },
      thread: { id: context.threadId, parentId: channelId },
      content: "",
      attachments: submission.attachments,
    }),
  });
});

test("the status lookup sends only its context and discards service-only fields", async () => {
  const requests = mock(async (_url: URL, _options: RequestInit) =>
    Response.json({
      ...draft,
      isDesigner: true,
      workshopUrl: link,
      canPublish: true,
      ignored: secret,
    }),
  );
  const client = createBadgeClient(origin, secret, channelId, requests);
  expect(await client.status(submission)).toEqual(Result.ok(draft));
  expect(requests.mock.calls[0]?.[0].href).toBe(`${origin}/badges/status`);
  expect(requests.mock.calls[0]?.[1].body).toBe(JSON.stringify(context));
});

test("a newer submission by the same designer lets the poller retire an old status", async () => {
  const next = {
    ...draft,
    sourceMessageId: "1418162647005790349",
    step: "confirmed",
  } satisfies BadgeStatus;
  const client = reply(Response.json({ ...next, isDesigner: true }));
  expect(await client.status(context)).toEqual(Result.ok(next));
});

test("only a final receipt can share an exact publication URL in the matching environment", async () => {
  const batch = "8f452753-5b62-5013-895a-e072cfaaba5e";
  const archive = `${previewOrigin}/api/admin/archive/${batch}/${"1".repeat(64)}`;
  const live = "https://phack.rs/badge-7-9";
  const receipt = { ...review, step: "done" } as const;
  for (const [host, parent, expected, invalid] of [
    [
      previewOrigin,
      previewChannel,
      archive,
      [
        live,
        archive.replace(batch, reviewId),
        archive.slice(0, -1),
        archive.replace("/archive/", "/other/"),
      ],
    ],
    [
      origin,
      channelId,
      live,
      [archive, live.replace("phack.rs", "phack.rs.example"), "https://phack.rs/other"],
    ],
  ] as const) {
    const read = (published?: string, step = "done") =>
      createBadgeClient(host, secret, parent, async () =>
        Response.json({ ...receipt, step, published, isDesigner: true, workshopUrl: link }),
      ).status(context);
    expect(await read(expected)).toEqual(Result.ok({ ...receipt, published: expected }));
    expect(Result.isError(await read(expected, "publishing"))).toBe(true);
    for (const url of [
      ...invalid,
      undefined,
      link,
      expected + "?share=private",
      expected + "#claim=" + token,
      expected + "\n",
      expected + ")(https://example.com",
      expected.replace("https://", "https://user@"),
      expected.replace("https:", "http:"),
      expected.replace(".rs/", ".rs/other/../").replace(".app/", ".app/other/../"),
    ]) {
      const result = await read(url);
      expect(Result.isError(result) && InvalidInput.is(result.error)).toBe(true);
      expect(JSON.stringify(result)).not.toContain(token);
    }
  }
});

test.each([
  { isDesigner: false },
  { threadId: context.messageId },
  { userId: context.threadId },
  { sourceMessageId: "invalid" },
  { version: -1 },
  { reviewId: "bad" },
  { step: "publish-now" },
])("rejects untrusted workshop status %j", async (change) => {
  const result = await reply(Response.json({ ...draft, isDesigner: true, ...change })).status(
    context,
  );
  expect(Result.isError(result) && InvalidInput.is(result.error)).toBe(true);
});

test("only access sends the actor and publication permission for this revision", async () => {
  for (const actor of [author, publisher]) {
    const request = mock(async (_url: URL, _options: RequestInit) =>
      Response.json({ workshopUrl: link, ignored: secret }),
    );
    const client = createBadgeClient(`${origin}/`, secret, channelId, request);
    const input = { ...actor, workshopUrl: link, attachments: submission.attachments };
    expect(await client.access(input)).toEqual(Result.ok(link));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0].href).toBe(`${origin}/badges/access`);
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      redirect: "error",
      signal: expect.any(AbortSignal),
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify(actor),
    });
  }
});

test("a different member cannot request the designer's link, even with extra privileges in the payload", async () => {
  const request = mock(async () => Response.json({ workshopUrl: link }));
  const client = createBadgeClient(origin, secret, channelId, request);
  for (const change of [
    { actorId: publisher.actorId, canManufacture: true },
    { actorId: "", canPublish: true },
    { userId: "bad" },
    { threadId: "bad" },
    { sourceMessageId: "bad" },
    { reviewId: "bad" },
    { version: -1 },
    { version: 1.5 },
  ]) {
    const outcome = await client.access({ ...author, ...change });
    expect(Result.isError(outcome) && InvalidInput.is(outcome.error)).toBe(true);
  }
  expect(request).not.toHaveBeenCalled();
});

test("only an exact claim on the configured origin is safe to send privately", async () => {
  for (const workshopUrl of [
    `http://badges.example.com/admin#claim=${token}`,
    `${origin}.invalid/admin#claim=${token}`,
    `${origin}@other.example/admin#claim=${token}`,
    `${origin}/admin?token=private#claim=${token}`,
    `${origin}/admin#draft=${reviewId}:2`,
    `${origin}/admin#handoff=${"a".repeat(64)}`,
    link.slice(0, -1),
    `${link}a`,
    `${link}=`,
    `${link}&next=invalid`,
    link.replace("_", "/"),
    link.replace("-", "+"),
    link.replace("-", "%2D"),
  ]) {
    const outcome = await reply(Response.json({ workshopUrl })).access(author);
    expect(Result.isError(outcome) && InvalidInput.is(outcome.error)).toBe(true);
    expect(JSON.stringify(outcome)).not.toContain(token);
  }
});

test("refuses invalid configuration and snowflakes before transport", async () => {
  const request = mock(async () => Response.json({ handled: true }));
  for (const url of [
    "invalid",
    "http://badges.example.com",
    origin + "/preview",
    origin + "?query",
    "https://bot:credential@badges.example.com",
  ]) {
    const client = createBadgeClient(url, secret, channelId, request);
    expect(Result.isError(await client.submit(submission))).toBe(true);
    expect(Result.isError(await client.access(author))).toBe(true);
  }
  expect(
    Result.isError(await createBadgeClient(origin, "short", channelId, request).access(author)),
  ).toBe(true);
  expect(
    Result.isError(await createBadgeClient(origin, "", channelId, request).status(context)),
  ).toBe(true);
  expect(
    Result.isError(
      await createBadgeClient(origin, secret, channelId, request).status({
        ...context,
        threadId: "",
      }),
    ),
  ).toBe(true);
  expect(request).not.toHaveBeenCalled();
});

test("access preserves definite denials, reports temporary failures and never discloses private responses", async () => {
  for (const status of [401, 403, 404, 409, 408, 429, 503]) {
    const outcome = await reply(new Response(`${link} ${secret}`, { status })).access(publisher);
    if (status === 408 || status === 429 || status === 503) {
      expect(Result.isError(outcome) && Transient.is(outcome.error)).toBe(true);
    } else {
      expect(
        Result.isError(outcome) && UpstreamError.is(outcome.error) && outcome.error.status,
      ).toBe(status);
    }
    expect(JSON.stringify(outcome)).not.toContain(secret);
    expect(JSON.stringify(outcome)).not.toContain(token);
  }
});

test("definitive rejection preserves the HTTP status and discards private response text", async () => {
  for (const status of [401, 403, 404, 409]) {
    const outcome = await reply(new Response(secret, { status })).submit(submission);
    expect(Result.isError(outcome) && UpstreamError.is(outcome.error) && outcome.error.status).toBe(
      status,
    );
    expect(JSON.stringify(outcome)).not.toContain(secret);
  }
});

test("only a definite missing submission is eligible for expiry after the grace period", async () => {
  const missing = await reply(new Response(secret, { status: 404 })).status(context);
  expect(Result.isError(missing) && UpstreamError.is(missing.error) && missing.error.status).toBe(
    404,
  );
  for (const status of [408, 429, 502]) {
    const read = await reply(new Response(secret, { status })).status(context);
    expect(Result.isError(read) && Transient.is(read.error)).toBe(true);
  }
});

test("ambiguous submissions require reconciliation and never retry the write", async () => {
  for (const failure of [
    new Response("bad response"),
    new Response("x".repeat(65_537)),
    Response.json({ handled: false }),
    new Response(secret, { status: 408 }),
    new Response(secret, { status: 503 }),
  ]) {
    const request = mock(async () => failure);
    const outcome = await createBadgeClient(origin, secret, channelId, request).submit(submission);
    expect(Result.isError(outcome) && RecoveryRequired.is(outcome.error)).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(outcome)).not.toContain(secret);
  }
});

test("transport errors keep signed attachment URLs and credentials private", async () => {
  const request = mock(async () => new Response()).mockRejectedValue(
    new DOMException(`${submission.attachments[0]?.url} ${secret} ${link}`, "TimeoutError"),
  );
  const client = createBadgeClient(origin, secret, channelId, request);
  const write = await client.submit(submission);
  const read = await client.status(context);
  const access = await client.access(author);
  expect(Result.isError(write) && RecoveryRequired.is(write.error)).toBe(true);
  expect(Result.isError(read) && Transient.is(read.error)).toBe(true);
  expect(Result.isError(access) && Transient.is(access.error)).toBe(true);
  const outcomes = JSON.stringify([write, read, access]);
  for (const sensitive of [secret, "signature=test", token])
    expect(outcomes).not.toContain(sensitive);
  expect(request).toHaveBeenCalledTimes(3);
});
