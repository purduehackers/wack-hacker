/** @fileoverview Run Discord edits and button clicks against the same saved render revisions. */
import { expect, mock, test } from "bun:test";

import {
  createConversationStore,
  renderProjectionSchema,
  type StoredRenderProjection,
  type TaskControl,
} from "@repo/shared/conversations";
import { Transient } from "@repo/shared/errors";
import type { WideEvent } from "@repo/shared/result/observe";
import { decodeRenderIntent, decodeRenderTarget, type RenderIntent } from "@repo/shared/wire";
import { Result } from "better-result";
import { z } from "zod";

import { applyLatest } from "../../utils/conversation/render.ts";
import type { ConversationFlowDeps } from "../../utils/conversation/types.ts";
import { ANCHOR, card, chart, fixture, SOURCE } from "./renderer.fixture.ts";
import { handleWorkCard } from "./work-card-interaction.ts";

const dispatchId = "c9b24619-5475-4e40-aeb0-803eeb06df88";
const sessionId = "session-one";
const eveTurnId = "turn-1";
const guildId = "1300000000000000004";
const requester = {
  userId: "1300000000000000003",
  username: "member",
  nickname: "Member",
  memberRoles: [],
};
const lease = { holder: "delivery", expiresAtMs: 2_000_000_000_000 };

function unexpected(): never {
  return expect.unreachable("Unexpected external call during a Discord render");
}

/** Stub the storage boundary and preserve the actual store's method signatures. */
function renderStore(intent: RenderIntent, control: TaskControl) {
  const store = createConversationStore({
    redis: {
      get: unexpected,
      set: unexpected,
      del: unexpected,
      expire: unexpected,
      eval: unexpected,
      incrby: unexpected,
      sadd: unexpected,
      smembers: unexpected,
      srem: unexpected,
      scard: unexpected,
      sismember: unexpected,
      exists: unexpected,
      pttl: unexpected,
      llen: unexpected,
    },
  });
  const target = {
    dispatchId,
    continuationKey: intent.continuationKey,
    messageId: SOURCE,
    channelId: intent.continuationKey,
    authChannelId: intent.continuationKey,
    requesterUserId: requester.userId,
  };
  const delivery = {
    dispatchId,
    messageId: SOURCE,
    sessionId,
    handoff: lease,
    turn: lease,
    deliveryRaw: JSON.stringify({ kind: "mention", content: "Original task" }),
  };
  let projection: StoredRenderProjection = { overflow: [], appliedRevision: 0 };
  function save(value: StoredRenderProjection) {
    const record = renderProjectionSchema.safeParse(value);
    if (!record.success) return expect.unreachable(record.error);
    projection = record.data;
  }
  store.renders.intent = async () => decodeRenderIntent(intent);
  store.renders.target = async () => decodeRenderTarget(target);
  store.renders.projection = async () => Result.ok(structuredClone(projection));
  store.deliveries.read = async () => ({ ...delivery, phase: "live" });
  store.cancellations.read = async () => structuredClone(control);
  store.render.claim = async () => "claimed";
  store.render.renew = async () => true;
  store.render.checkpoint = async (_id, _token, state, appliedRevision) => {
    save({ ...state, appliedRevision });
    return true;
  };
  store.render.complete = async (completion) => {
    save({ ...completion.projection, appliedRevision: completion.appliedRevision });
    return "caught-up";
  };
  const released = mock(async () => true);
  store.render.release = released;
  return { store, delivery, target, released, saved: () => projection };
}

const row = z.object({
  components: z.array(
    z.object({ components: z.array(z.object({ label: z.string(), custom_id: z.string() })) }),
  ),
});

function conversation() {
  const discord = fixture();
  const intent: RenderIntent = {
    dispatchId,
    sessionId,
    eveTurnId,
    continuationKey: discord.channelId,
    messageId: SOURCE,
    revision: 1,
    phase: "streaming",
    text: "",
    activity: "Thinking…",
  };
  const control: TaskControl = { capability: "exact-turn-cancel-v1", sessionId, eveTurnId };
  const state = renderStore(intent, control);
  const reports: WideEvent[] = [];
  const record = mock<ConversationFlowDeps["turnMessages"]["record"]>(async () =>
    Result.ok(undefined),
  );
  const supportsCancel = mock(async () => true);
  const deps: ConversationFlowDeps = {
    store: state.store,
    rest: discord.rest,
    turnMessages: { record },
    eve: {
      prepareContinuation: unexpected,
      sendCancel: unexpected,
      sendSteer: unexpected,
      streamAccess: unexpected,
      sendReset: unexpected,
      sendMessage: unexpected,
      sendInteraction: unexpected,
      supportsCancel,
      fetchArtifact: discord.loadArtifact,
    },
    reporter: { emit: (event) => reports.push(event), captureDefect: unexpected },
    schedules: { admit: unexpected },
  };
  const paint = () => applyLatest(deps, dispatchId);
  function buttons() {
    const write = discord.writes.findLast(
      ({ id, body }) => id === ANCHOR && row.safeParse(body).success,
    );
    const parsed = row.safeParse(write?.body);
    if (!parsed.success) return expect.unreachable(parsed.error);
    return parsed.data.components.flatMap((entry) => entry.components);
  }
  return {
    ...state,
    record,
    reports,
    discord,
    control,
    intent,
    paint,
    supportsCancel,
    buttons,
    deps,
  };
}

async function click(f: ReturnType<typeof conversation>, label: string) {
  const button = f.buttons().find((entry) => entry.label === label);
  if (!button) return expect.unreachable("Control missing from the actual Discord message");
  const responses: string[] = [];
  await handleWorkCard(
    {
      guildId,
      renders: f.store.renders,
      cancellations: f.store.cancellations,
      reporter: f.deps.reporter,
      flow: {
        supportsCancel: f.supportsCancel,
        cancel: async (payload) => {
          f.control.request = { payload, status: "pending" };
          return "pending";
        },
      },
    },
    {
      customId: button.custom_id,
      interactionId: "1300000000000000005",
      channelId: f.target.channelId,
      guildId,
      messageId: ANCHOR,
      access: async () => Result.ok({ visible: true, diagnostics: true, principal: requester }),
      defer: async () => {},
      respond: async (message) => {
        responses.push(message.content ?? "");
      },
      followUp: unexpected,
    },
  );
  expect(responses).toHaveLength(1);
  return responses[0];
}

test("the Stop button targets the promoted reply through acknowledgement, cancellation and replay", async () => {
  const f = conversation();
  await f.paint();
  expect(f.discord.messages.get(ANCHOR)).toBe("Working…");
  expect(f.buttons()).toEqual([]);

  Object.assign(f.intent, {
    revision: 2,
    activity: "calling get_calendar",
    text: "Checking the calendar.",
  });
  await f.paint();
  expect(f.discord.messages.get(ANCHOR)).toContain("Original task");
  expect(f.discord.messages.get(ANCHOR)).not.toContain("get_calendar");
  expect(f.buttons().map((button) => button.label)).toEqual(["Details", "Stop"]);
  expect(await click(f, "Stop")).toContain("saved your stop request");
  const request = f.control.request;
  if (!request) return expect.unreachable("Missing cancellation request");
  expect(request.payload).toMatchObject({
    dispatchId,
    sessionId,
    eveTurnId,
    anchorMessageId: ANCHOR,
    renderRevision: 2,
    principal: requester,
  });

  f.delivery.deliveryRaw = JSON.stringify({ kind: "mention", content: "Later task" });
  f.intent.revision = 3;
  await f.paint();
  expect(f.discord.messages.get(ANCHOR)).toContain("Stop requested");
  expect(f.buttons().map((button) => button.label)).toEqual(["Details"]);
  request.status = "accepted";
  f.intent.revision = 4;
  await f.paint();
  expect(f.discord.messages.get(ANCHOR)).toContain("Stopping");
  expect(f.discord.messages.get(ANCHOR)).not.toContain("Cancelled");

  f.control.outcome = "cancelled";
  Object.assign(f.intent, {
    revision: 5,
    phase: "cancelled",
    footer: "`reference` · 12.0s · 10 tokens",
  });
  await f.paint();
  const message = f.discord.messages.get(ANCHOR);
  expect(message).toContain("Cancelled. Earlier actions still apply.");
  expect(message).toContain("Original task");
  expect(message).not.toContain("tokens");
  expect(f.record.mock.calls).toEqual([
    [ANCHOR, { sessionId, eveTurnId, requesterUserId: requester.userId }],
  ]);
  const writes = f.discord.writes.length;
  await f.paint();
  expect(f.discord.writes).toHaveLength(writes);
  expect(f.record).toHaveBeenCalledTimes(1);
  expect(f.reports.every((event) => event.status === "ok")).toBe(true);
});

test("an upload retry retires the approval once and keeps the pending answer private", async () => {
  const f = conversation();
  f.intent.text = "Draft ".repeat(400);
  f.intent.inputRequests = [
    {
      kind: "tool-approval",
      recipientUserId: requester.userId,
      requestId: "approve",
      prompt: "Publish the event?",
      options: [{ id: "approve", label: "Approve" }],
    },
  ];
  await f.paint();
  const approvalId = f.saved().hitlMessageId;
  expect(approvalId).toBeDefined();
  expect(f.discord.writes.find((entry) => entry.id === approvalId)?.body).toMatchObject({
    allowed_mentions: { users: [requester.userId] },
  });
  expect(f.discord.writes.find((entry) => entry.id === ANCHOR)?.body).toMatchObject({
    allowed_mentions: { parse: [] },
  });

  const text = "Final answer 🪿 ".repeat(700);
  const artifact = chart(1);
  Object.assign(f.intent, {
    revision: 2,
    phase: "completed",
    text,
    activity: "",
    inputRequests: [],
    artifacts: [artifact],
    embeds: [card],
    footer: "`reference` · 12.0s · 10 tokens",
  });
  f.discord.upload.mockRejectedValueOnce({ status: 503, message: "try again" });
  await f.paint();
  expect(f.released).toHaveBeenCalledWith(dispatchId, "claimed");
  expect(f.saved().appliedRevision).toBe(1);
  expect(f.saved().hitlMessageId).toBeUndefined();
  expect(f.record).not.toHaveBeenCalled();
  expect(await click(f, "Full result")).toContain("temporarily unavailable");
  expect(f.discord.messages.get(ANCHOR)).not.toContain("Final answer");

  await f.paint();
  expect(f.saved().appliedRevision).toBe(2);
  expect(f.saved().embedMessageId).toBe(ANCHOR);
  expect(f.saved().artifactMessageId).toBe(ANCHOR);
  expect(f.discord.loadArtifact).toHaveBeenCalledWith(
    artifact,
    dispatchId,
    f.intent.continuationKey,
  );
  expect(f.discord.filenames()).toHaveLength(2);
  const file = f.discord.filenames().find((name) => name.endsWith(".md"));
  expect(new TextDecoder().decode(f.discord.files.get(file ?? ""))).toBe(text);
  expect(
    f.discord.writes.filter((entry) => entry.id === approvalId && entry.method === "patch"),
  ).toHaveLength(1);
  expect(f.record).toHaveBeenCalledTimes(1);
  expect(f.discord.messages.size).toBe(2);
});

test("an unavailable cancellation route leaves the answer usable and hides Stop", async () => {
  const f = conversation();
  f.supportsCancel.mockRejectedValueOnce(new Error("route unavailable"));
  f.intent.activity = "calling get_calendar";
  await f.paint();
  expect(f.buttons().map((button) => button.label)).toEqual(["Details"]);
  expect(f.reports).toContainEqual(
    expect.objectContaining({ op: "agent.work-card.cancel-capability", status: "error" }),
  );
  expect(f.saved().appliedRevision).toBe(1);
  f.intent.revision = 2;
  f.intent.phase = "completed";
  f.intent.text = "The event is on Friday.";
  await f.paint();
  expect(f.discord.messages.get(ANCHOR)).toContain(f.intent.text);
  expect(f.record).toHaveBeenCalledTimes(1);
});

test("a lost lease defers all Discord writes and a later delivery cannot supply the title", async () => {
  const f = conversation();
  f.intent.activity = "Checking events";
  f.delivery.dispatchId = "66782c83-ba83-453c-9352-2ba10fb345cb";
  f.delivery.deliveryRaw = JSON.stringify({ kind: "mention", content: "Unrelated request" });
  f.store.render.renew = mock(async () => true).mockResolvedValueOnce(false);
  await f.paint();
  expect(f.discord.writes).toEqual([]);
  expect(f.saved()).toEqual({ overflow: [], appliedRevision: 0 });
  expect(f.released).toHaveBeenCalledTimes(1);

  await f.paint();
  expect(f.saved().workCard?.title).toBe("Your request");
  expect(f.discord.messages.get(ANCHOR)).not.toContain("Unrelated request");
  expect(f.saved().appliedRevision).toBe(1);
});

test("a failed reply index write retries without posting the confirmed answer or files twice", async () => {
  const f = conversation();
  f.intent.phase = "completed";
  f.intent.activity = "";
  f.intent.text = "Long answer ".repeat(900);
  f.intent.artifacts = [chart(1)];
  f.record.mockResolvedValueOnce(
    Result.err(new Transient({ operation: "turn-message.record", detail: "lost connection" })),
  );
  await f.paint();
  expect(f.saved().artifactMessageId).toBe(ANCHOR);
  expect(f.saved().appliedRevision).toBe(0);
  expect(f.released).toHaveBeenCalledTimes(1);
  const writes = f.discord.writes.length;
  await f.paint();
  expect(f.saved().appliedRevision).toBe(1);
  expect(f.record).toHaveBeenCalledTimes(2);
  expect(f.discord.writes).toHaveLength(writes);
  expect(f.discord.upload).toHaveBeenCalledTimes(1);
  expect(f.discord.messages.size).toBe(1);
});
