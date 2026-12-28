import { afterEach, expect, test } from "bun:test";

import { UpstreamError } from "@repo/shared/errors";
import { Result } from "@repo/shared/result";
import type { WideEvent } from "@repo/shared/result/observe";
import type { SessionEvent } from "eve/client";

import type { AgentClient } from "../../agent/client.ts";
import {
  followSubagent,
  stopAllFollowers,
  stopFollowing,
  subagentProgress,
} from "./subagent-follower.ts";

const at = "2026-12-03T12:00:00.000Z";
const delegation = { sessionId: "parent", callId: "call", name: "github", startedAt: at };
const dispatch = "dispatch";
const thread = "thread";
const opened: SessionEvent = {
  type: "child.opened",
  data: {
    sessionId: "child",
    owner: { callId: delegation.callId },
    name: delegation.name,
    stream: "https://unused.invalid",
  },
};

function content(kind: string, value: string): SessionEvent {
  return { type: "content.completed", data: { kind, value, partId: "part", phase: "narration" } };
}

type Call = Extract<SessionEvent, { type: "call.requested" }>;
function call(capability: Call["data"]["capability"]): Call {
  return {
    type: "call.requested",
    data: { capability, owner: { turnId: "turn" }, callId: capability.name },
  };
}

type Line = { at: string; facts: SessionEvent[] } | { progress: SessionEvent };
function feed(...lines: readonly Line[]) {
  const body = [...lines, { $eve: "stream.ended" }].map((line) => JSON.stringify(line)).join("\n");
  return new Response(body + "\n", {
    headers: { "x-eve-stream-version": "27", "content-type": "application/x-ndjson" },
  });
}

function fixture(
  baseUrl: string,
  refresh = async () => true,
  runtime = "eve-1.30.0",
  mint?: AgentClient["streamToken"],
) {
  const reports: WideEvent[] = [];
  const lines: string[] = [];
  const leases: string[][] = [];
  let tokens = 0;
  const addresses: { continuationKey: string; dispatchId: string }[] = [];
  const deps = {
    eve: {
      async streamAccess(address: { continuationKey: string; dispatchId: string }) {
        addresses.push(address);
        return Result.ok({
          runtime,
          client: {
            baseUrl,
            streamToken: mint ?? (async () => Result.ok(`token-${++tokens}`)),
          },
        });
      },
    },
    reporter: {
      emit(event: WideEvent) {
        reports.push(event);
      },
    },
    store: {
      delivery: {
        async refreshTurn(key: string, id: string) {
          leases.push([key, id]);
          return refresh();
        },
      },
    },
  };
  function start() {
    followSubagent(deps, dispatch, thread, delegation, async () => {
      lines.push(subagentProgress(dispatch) ?? "");
    });
  }
  return { start, lines, reports, leases, addresses };
}

afterEach(stopAllFollowers);

test("follows the authorized child path and only paints visible activity in the current delegation", async () => {
  const connections: { url: URL; auth: string | null; oidc: string | null }[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = URL.parse(request.url);
      if (!url) return Response.error();
      connections.push({
        url,
        auth: request.headers.get("authorization"),
        oidc: request.headers.get("x-vercel-trusted-oidc-idp-token"),
      });
      if (url.pathname.endsWith("/descendants/stream"))
        return feed(
          { progress: { type: "content.delta", data: { delta: "delta", partId: "part" } } },
          {
            at: "2026-12-03T11:59:59.800Z",
            facts: [
              content("reasoning", "private reasoning"),
              call({ name: "internal", kind: "tool", hidden: true }),
              call({ name: "wait", kind: "control" }),
              call({ name: "list_issues", kind: "tool", label: "Checking issues" }),
              content("text", "Found two issues"),
            ],
          },
        );
      return feed({ at: "2026-12-01T00:00:00.000Z", facts: [opened] }, { at, facts: [opened] });
    },
  });
  const f = fixture(server.url.href);
  f.start();
  f.start();
  await waitFor(() => f.lines.length >= 3);
  expect(f.addresses).toEqual([{ continuationKey: thread, dispatchId: dispatch }]);
  expect(f.reports).toEqual([]);
  expect(f.lines).toEqual([
    "github started",
    "github: Checking issues",
    "github: Found two issues",
  ]);
  expect(f.leases).toEqual(Array.from({ length: 3 }, () => [thread, dispatch]));
  expect(connections.map(({ url }) => url.pathname)).toEqual([
    "/eve/v1/session/parent/stream",
    "/eve/v1/session/parent/descendants/stream",
  ]);
  expect(connections[1]?.url.searchParams.get("children")).toBe(
    JSON.stringify([{ sessionId: "child", position: 1 }]),
  );
  expect(connections.map(({ auth, oidc }) => [auth, oidc])).toEqual([
    ["Bearer token-1", "token-1"],
    ["Bearer token-2", "token-2"],
  ]);
  stopFollowing(dispatch);
  expect(subagentProgress(dispatch)).toBeUndefined();
});

test("a deployment with an older stream version cannot renew the lease", async () => {
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("legacy", { headers: { "x-eve-stream-version": "26" } }),
  });
  const f = fixture(server.url.href);
  f.start();
  await waitFor(() => f.reports.length > 0);
  expect(f.reports[0]?.errorMessage).toContain("Unsupported message stream version");
  expect(f.leases).toEqual([]);
  expect(f.lines).toEqual([]);
});

test("losing the lease clears progress and prevents new child connections", async () => {
  let requests = 0;
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests += 1;
      return feed({ at, facts: [content("text", "working"), opened] });
    },
  });
  let held = true;
  const f = fixture(server.url.href, async () => {
    const prior = held;
    held = false;
    return prior;
  });
  f.start();
  await waitFor(() => f.leases.length >= 2 && subagentProgress(dispatch) === undefined);
  expect(requests).toBe(1);
  expect(f.lines).toEqual(["github: working"]);
  expect(f.reports).toEqual([]);
});

test("stopping during a lease renewal prevents a late progress update", async () => {
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => feed({ at, facts: [content("text", "stale")] }),
  });
  const renewal = Promise.withResolvers<boolean>();
  const f = fixture(server.url.href, () => renewal.promise);
  f.start();
  await waitFor(() => f.leases.length === 1);
  stopFollowing(dispatch);
  renewal.resolve(true);
  await Bun.sleep(0);
  expect(f.lines).toEqual([]);
  expect(subagentProgress(dispatch)).toBeUndefined();
  expect(f.reports).toEqual([]);
});

async function waitFor(done: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!done() && Date.now() < deadline) await Bun.sleep(5);
  expect(done()).toBe(true);
}

function legacyFeed(id: string, body: string) {
  return new Response(body, {
    headers: {
      "x-eve-stream-version": "21",
      "x-eve-stream-format": "ndjson",
      "x-eve-session-id": id,
      "content-type": "application/x-ndjson",
    },
  });
}

function legacyFrame<T>(type: string, data?: T, time = at) {
  return JSON.stringify({ type, data, meta: { at: time, id: crypto.randomUUID() } }) + "\n";
}

test("retained deployments reconnect at the v21 record cursor and mint credentials at the original origin", async () => {
  const connections: { path: string; auth: string | null; oidc: string | null }[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = URL.parse(request.url);
      if (!url) return Response.error();
      connections.push({
        path: url.pathname + url.search,
        auth: request.headers.get("authorization"),
        oidc: request.headers.get("x-vercel-trusted-oidc-idp-token"),
      });
      if (url.pathname.endsWith("/child/stream"))
        return legacyFeed(
          "child",
          legacyFrame("actions.requested", {
            actions: [{ kind: "tool-call", toolName: "read_pr" }],
          }) +
            legacyFrame("message.completed", { message: "Ready ⚡" }) +
            legacyFrame("session.completed"),
        );
      if (!url.search)
        return legacyFeed(
          "parent",
          legacyFrame(
            "subagent.called",
            { name: "old", childSessionId: "old" },
            "2021-12-01T00:00:00.000Z",
          ) +
            legacyFrame("subagent.called", {
              name: "remote",
              childSessionId: "other",
              remote: { url: "https://unused.invalid" },
            }) +
            legacyFrame("message.appended", { messageDelta: "irrelevant" }) +
            legacyFrame("reasoning.completed", { reasoning: "sensitive" }) +
            legacyFrame("subagent.event", {
              subagentName: "local",
              event: { type: "actions.requested", data: { actions: [{ kind: "load-skill" }] } },
            }) +
            '{"type":"subagent.',
        );
      return legacyFeed(
        "parent",
        legacyFrame("subagent.called", { name: "github", childSessionId: "child" }) +
          legacyFrame("session.completed"),
      );
    },
  });
  const f = fixture(server.url.href, undefined, "eve-0.31.3");
  f.start();
  f.start();
  await waitFor(() => f.lines.length >= 4 || f.reports.length > 0);
  expect(f.reports).toEqual([]);
  expect(f.addresses).toEqual([{ continuationKey: thread, dispatchId: dispatch }]);
  expect(f.lines).toEqual([
    "local: loading a skill",
    "github started",
    "github: read_pr",
    "github: Ready ⚡",
  ]);
  expect(f.leases).toEqual(Array.from({ length: 4 }, () => [thread, dispatch]));
  expect(connections).toEqual([
    { path: "/eve/v1/session/parent/stream", auth: "Bearer token-1", oidc: "token-1" },
    { path: "/eve/v1/session/parent/stream?startIndex=5", auth: "Bearer token-2", oidc: "token-2" },
    { path: "/eve/v1/session/child/stream", auth: "Bearer token-3", oidc: "token-3" },
  ]);
});

test.each(["version", "session", "syntax", "redirect"])(
  "v21 refuses mismatched %s without renewing a lease",
  async (reason) => {
    let requests = 0;
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        if (reason === "redirect")
          return new Response("", { status: 307, headers: { location: "/redirected" } });
        if (reason === "version") return feed({ at, facts: [opened] });
        const input =
          reason === "syntax"
            ? "{malformed}\n"
            : legacyFrame("message.completed", { message: "wrong thread" });
        return legacyFeed(reason === "session" ? "other" : "parent", input);
      },
    });
    const f = fixture(server.url.href, undefined, "eve-0.31.3");
    f.start();
    await waitFor(() => f.reports.length > 0);
    expect(requests).toBe(1);
    expect(f.lines).toEqual([]);
    expect(f.leases).toEqual([]);
  },
);

test("an unrecognized deployment never attempts the current runtime", async () => {
  const f = fixture("https://unused.invalid", undefined, "eve-0.81.1");
  f.start();
  await waitFor(() => f.reports.length > 0);
  expect(f.reports[0]?.errorMessage).toContain("Unsupported execution runtime");
  expect(f.leases).toEqual([]);
});

test.each(["eve-0.31.3", "eve-1.30.0"])(
  "%s never opens an anonymous stream on credential failure",
  async (runtime) => {
    let requests = 0;
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        return new Response("", { status: 401 });
      },
    });
    const f = fixture(server.url.href, undefined, runtime, async () =>
      Result.err(new UpstreamError({ service: "mint", status: 403, detail: "unavailable" })),
    );
    f.start();
    await waitFor(() => f.reports.length > 0);
    expect(requests).toBe(0);
    expect(f.reports).toHaveLength(1);
    expect(f.leases).toEqual([]);
  },
);
