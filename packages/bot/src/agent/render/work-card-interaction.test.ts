/** @fileoverview Exercise the private interaction port with synthetic Discord and Redis failures. */
import { expect, mock, test } from "bun:test";

import type { TaskControl } from "@repo/shared/conversations";
import { Transient, UpstreamError } from "@repo/shared/errors";
import type { CancelRequestPayload, RenderIntent, RenderTarget } from "@repo/shared/wire";
import { Result } from "better-result";
import {
  MessageFlags,
  type InteractionEditReplyOptions,
  type InteractionReplyOptions,
} from "discord.js";

import { handleWorkCard, type WorkCardInteraction } from "./work-card-interaction.ts";
import { workCardCustomId } from "./work-card.ts";

const intent: RenderIntent = {
  dispatchId: "c9b24619-5475-4e40-aeb0-803eeb06df88",
  continuationKey: "100000000000000001",
  messageId: "100000000000000002",
  sessionId: "session-private-reference",
  eveTurnId: "turn-example",
  revision: 3,
  phase: "completed",
  text: "The event has been updated.",
  activity: "calling cms_events_update",
  footer: "`privateid` · 10.0s · 1,000 tokens",
};
const target: RenderTarget = {
  dispatchId: intent.dispatchId,
  continuationKey: intent.continuationKey,
  messageId: intent.messageId,
  channelId: intent.continuationKey,
  authChannelId: intent.continuationKey,
  requesterUserId: "100000000000000003",
};
const MESSAGE = "100000000000000004";
const GUILD = "100000000000000005";

function fixture(
  options: { readonly text?: string; readonly expired?: boolean; readonly applied?: number } = {},
) {
  const order: string[] = [];
  const responses: InteractionEditReplyOptions[] = [];
  const errors: unknown[] = [];
  const followUps: InteractionReplyOptions[] = [];
  const deps = {
    guildId: GUILD,
    renders: {
      intent: async () => {
        order.push("intent");
        return Result.ok(
          options.expired ? undefined : { ...intent, text: options.text ?? intent.text },
        );
      },
      target: async () => Result.ok(target),
      projection: async () =>
        Result.ok({
          anchorMessageId: MESSAGE,
          overflow: [],
          appliedRevision: options.applied ?? 3,
          workCard: { title: "Update the event" },
        }),
    },
    reporter: {
      emit: (event: unknown) => {
        errors.push(event);
      },
      captureDefect: (cause: unknown) => {
        errors.push(cause);
      },
    },
  };
  const interaction: WorkCardInteraction = {
    interactionId: "100000000000000006",
    customId: workCardCustomId(intent.dispatchId, 3, "details"),
    channelId: target.channelId,
    guildId: GUILD,
    messageId: MESSAGE,
    defer: async () => {
      order.push("defer");
    },
    respond: async (message) => {
      responses.push(message);
    },
    followUp: async (message) => {
      followUps.push(message);
    },
    access: async () => Result.ok({ visible: true, diagnostics: true }),
  };
  return { deps, interaction, order, responses, errors, followUps };
}

test("defers before loading requester diagnostics", async () => {
  const f = fixture();
  await handleWorkCard(f.deps, f.interaction);
  expect(f.order[0]).toBe("defer");
  expect(f.responses[0]?.content).toContain("session-private-reference");
  expect(f.responses[0]?.content).toContain("1,000 tokens");
  expect(f.responses[0]?.allowedMentions).toEqual({ parse: [] });
});

test("old read-only buttons show the latest visible state and reject future revisions", async () => {
  const f = fixture();
  await handleWorkCard(f.deps, {
    ...f.interaction,
    customId: workCardCustomId(intent.dispatchId, 1, "details"),
  });
  expect(f.responses[0]?.content).toContain("Response ready");
  await handleWorkCard(f.deps, {
    ...f.interaction,
    customId: workCardCustomId(intent.dispatchId, 4, "details"),
  });
  expect(f.responses[1]?.content).toContain("expired or been replaced");
});

test("an expired record, replaced anchor, wrong channel or wrong guild cannot expose task data", async () => {
  const expired = fixture({ expired: true });
  await handleWorkCard(expired.deps, expired.interaction);
  expect(expired.responses[0]?.content).toContain("expired");
  for (const overrides of [
    { messageId: "100000000000000099" },
    { channelId: "100000000000000099" },
    { guildId: "100000000000000099" },
  ]) {
    const f = fixture();
    await handleWorkCard(f.deps, { ...f.interaction, ...overrides });
    expect(f.responses[0]?.content).toContain("expired");
    expect(f.responses[0]?.content).not.toContain("private");
  }
});

test("revoked channel access fails closed even for a requester", async () => {
  const f = fixture();
  await handleWorkCard(f.deps, {
    ...f.interaction,
    access: async () => Result.ok({ visible: false, diagnostics: true }),
  });
  expect(f.responses[0]?.content).toContain("no longer have access");
  expect(f.responses[0]?.content).not.toContain("private");
});

test("channel viewers see public state and full results but no private diagnostics", async () => {
  const f = fixture();
  const viewer = {
    ...f.interaction,
    access: async () => Result.ok({ visible: true, diagnostics: false }),
  };
  await handleWorkCard(f.deps, viewer);
  expect(f.responses[0]?.content).toContain("Response ready");
  expect(f.responses[0]?.content).not.toContain("private");
  expect(f.responses[0]?.content).not.toContain("cms_events_update");
  await handleWorkCard(f.deps, {
    ...viewer,
    customId: workCardCustomId(intent.dispatchId, 3, "result"),
  });
  expect(f.responses[1]?.content).toBe(intent.text);
});

test("full result delivers every saved character with mentions disabled", async () => {
  const text = "<@100000000000000003> @everyone 🪿\n".repeat(200);
  const f = fixture({ text });
  await handleWorkCard(f.deps, {
    ...f.interaction,
    customId: workCardCustomId(intent.dispatchId, 3, "result"),
  });
  expect(f.responses[0]).toMatchObject({
    files: [{ name: "wack-response.md", attachment: Buffer.from(text, "utf8") }],
    allowedMentions: { parse: [] },
  });
});

test("temporary read and permission failures produce a recoverable private response", async () => {
  const f = fixture();
  const read = mock(f.deps.renders.intent).mockRejectedValueOnce(new Error("Redis unavailable"));
  await handleWorkCard({ ...f.deps, renders: { ...f.deps.renders, intent: read } }, f.interaction);
  expect(f.responses[0]?.content).toContain("temporarily unavailable");
  expect(f.errors).toHaveLength(1);
  const permissions = fixture();
  await handleWorkCard(permissions.deps, {
    ...permissions.interaction,
    access: async () =>
      Result.err(new Transient({ operation: "check channel", detail: "timeout" })),
  });
  expect(permissions.responses[0]?.content).toContain("temporarily unavailable");
  await handleWorkCard(permissions.deps, {
    ...permissions.interaction,
    access: async () =>
      Result.err(new UpstreamError({ service: "discord", status: 404, detail: "Unknown member" })),
  });
  expect(permissions.responses[1]?.content).toContain("no longer have access");
});

function stopFixture() {
  const f = fixture();
  const calls: CancelRequestPayload[] = [];
  const control: TaskControl = {
    capability: "exact-turn-cancel-v1",
    sessionId: intent.sessionId,
    eveTurnId: intent.eveTurnId,
  };
  const deps = {
    ...f.deps,
    renders: {
      ...f.deps.renders,
      intent: async () => Result.ok({ ...intent, phase: "streaming" as const }),
    },
    cancellations: { read: async () => control },
    flow: {
      supportsCancel: async () => true,
      cancel: async (payload: CancelRequestPayload) => {
        calls.push(payload);
        return "accepted" as const;
      },
    },
  };
  const principal = {
    userId: target.requesterUserId,
    username: "requester",
    nickname: "Requester",
    memberRoles: [],
  };
  const interaction = {
    ...f.interaction,
    customId: workCardCustomId(intent.dispatchId, intent.revision, "stop"),
    access: async () => Result.ok({ visible: true, diagnostics: true, principal }),
  };
  return { ...f, deps, interaction, calls, principal, control };
}

test("Stop sends exact coordinates and waits for cancellation confirmation", async () => {
  const f = stopFixture();
  await handleWorkCard(f.deps, f.interaction);
  expect(f.order[0]).toBe("defer");
  expect(f.calls).toEqual([
    {
      continuationKey: intent.continuationKey,
      dispatchId: intent.dispatchId,
      sessionId: intent.sessionId,
      eveTurnId: intent.eveTurnId,
      renderRevision: intent.revision,
      anchorMessageId: MESSAGE,
      channelId: target.channelId,
      interactionId: f.interaction.interactionId,
      principal: f.principal,
    },
  ]);
  expect(f.responses[0]?.content).toContain("only after the agent confirms");
  expect(f.responses[0]?.allowedMentions).toEqual({ parse: [] });
});

test("Stop refuses old/future revisions, replaced anchors, and completed tasks without execution", async () => {
  for (const overrides of [
    { customId: workCardCustomId(intent.dispatchId, intent.revision - 1, "stop") },
    { customId: workCardCustomId(intent.dispatchId, intent.revision + 1, "stop") },
    { messageId: "100000000000000099" },
  ]) {
    const f = stopFixture();
    await handleWorkCard(f.deps, { ...f.interaction, ...overrides });
    expect(f.calls).toHaveLength(0);
  }
  const f = stopFixture();
  await handleWorkCard(
    {
      ...f.deps,
      renders: { ...f.deps.renders, intent: async () => Result.ok(intent) },
    },
    f.interaction,
  );
  expect(f.calls).toHaveLength(0);
  expect(f.responses[0]?.content).toContain("already ended");
});

test("Stop requires the current requester and channel access", async () => {
  const f = stopFixture();
  await handleWorkCard(f.deps, {
    ...f.interaction,
    access: async () =>
      Result.ok({
        visible: true,
        diagnostics: true,
        principal: { ...f.principal, userId: "100000000000000099" },
      }),
  });
  expect(f.calls).toHaveLength(0);
  expect(f.responses[0]?.content).toContain("Only the person");
  await handleWorkCard(f.deps, {
    ...f.interaction,
    access: async () => Result.ok({ visible: false, diagnostics: true, principal: f.principal }),
  });
  expect(f.calls).toHaveLength(0);
  expect(f.responses[1]?.content).toContain("no longer have access");
});

test("old runtimes, missing metadata, and mismatched engine turns cannot advertise functional Stop", async () => {
  const f = stopFixture();
  await handleWorkCard(
    {
      ...f.deps,
      flow: { ...f.deps.flow, supportsCancel: async () => false },
    },
    f.interaction,
  );
  expect(f.calls).toHaveLength(0);
  expect(f.responses[0]?.content).toBe("Stop isn’t available for this task yet.");
  await handleWorkCard(
    {
      ...f.deps,
      cancellations: { read: async () => undefined },
    },
    f.interaction,
  );
  expect(f.calls).toHaveLength(0);
  expect(f.responses[1]?.content).toBe("Stop isn’t available for this task yet.");
});

test("corrupt optional control metadata reports a defect but leaves Details and Full result available", async () => {
  const f = stopFixture();
  const deps = {
    ...f.deps,
    cancellations: {
      read: mock(f.deps.cancellations.read).mockRejectedValue(new Error("Invalid task control")),
    },
  };
  await handleWorkCard(deps, {
    ...f.interaction,
    customId: workCardCustomId(intent.dispatchId, intent.revision, "details"),
  });
  expect(f.responses[0]?.content).toContain("Working");
  await handleWorkCard(deps, {
    ...f.interaction,
    customId: workCardCustomId(intent.dispatchId, intent.revision, "result"),
  });
  expect(f.responses[1]?.content).toBe(intent.text);
  await handleWorkCard(deps, f.interaction);
  expect(f.responses[2]?.content).toBe("Stop isn’t available for this task yet.");
  expect(f.calls).toHaveLength(0);
  expect(f.errors).toHaveLength(3);
});

test("an upload failure replaces any ambiguous attachment and delivers every chunk privately", async () => {
  const text = "a".repeat(1899) + "🪿 @everyone <@100000000000000003>\n".repeat(283);
  const f = fixture({ text });
  const upload = mock(f.interaction.respond).mockRejectedValueOnce(
    new Error("private upload failed"),
  );
  await handleWorkCard(f.deps, {
    ...f.interaction,
    customId: workCardCustomId(intent.dispatchId, intent.revision, "result"),
    respond: upload,
  });
  expect(upload).toHaveBeenCalledTimes(2);
  expect(f.errors).toEqual([expect.objectContaining({ op: "agent.work-card.upload" })]);
  expect(f.responses).toHaveLength(1);
  expect(f.responses[0]).toMatchObject({ attachments: [], components: [] });
  const chunks = [...f.responses, ...f.followUps];
  expect(chunks.map((part) => part.content).join("")).toBe(text);
  for (const part of chunks) {
    expect(part.allowedMentions).toEqual({ parse: [] });
    expect(part.content?.length).toBeLessThanOrEqual(1900);
    expect(part.content).not.toMatch(/[\uD800-\uDFFF]/u);
  }
  for (const part of f.followUps)
    expect(part.flags).toBe(MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds);
});

test("a failed private follow-up reports the interruption without revealing diagnostics", async () => {
  const f = fixture({ text: "secret".repeat(700) });
  await handleWorkCard(f.deps, {
    ...f.interaction,
    customId: workCardCustomId(intent.dispatchId, intent.revision, "result"),
    respond: mock(f.interaction.respond).mockRejectedValueOnce(new Error("upload unavailable")),
    followUp: mock(f.interaction.followUp).mockRejectedValueOnce(new Error("secret webhook URL")),
  });
  expect(f.errors).toHaveLength(2);
  expect(JSON.stringify(f.errors)).not.toContain("secret");
  expect(f.responses.at(-1)?.content).toContain("temporarily unavailable");
});

test("no acknowledgment means no data read and no Stop request", async () => {
  const f = stopFixture();
  await handleWorkCard(f.deps, {
    ...f.interaction,
    defer: mock(f.interaction.defer).mockRejectedValueOnce(new Error("expired interaction")),
  });
  expect(f.errors).toMatchObject([{ op: "agent.work-card.defer" }]);
  expect(f.order).toEqual([]);
  expect(f.calls).toEqual([]);
  expect(f.responses).toEqual([]);
});

test("the latest saved result stays private until the renderer publishes that revision", async () => {
  const f = fixture({ applied: 2 });
  await handleWorkCard(f.deps, {
    ...f.interaction,
    customId: workCardCustomId(intent.dispatchId, 2, "result"),
  });
  expect(f.responses[0]?.content).toContain("temporarily unavailable");
  expect(f.responses[0]?.content).not.toContain(intent.text);
});

test("a control for a different dispatch, source or conversation cannot show a result", async () => {
  for (const overrides of [
    { dispatchId: "another" },
    { messageId: MESSAGE },
    { continuationKey: GUILD },
  ]) {
    const f = fixture();
    await handleWorkCard(
      {
        ...f.deps,
        renders: { ...f.deps.renders, target: async () => Result.ok({ ...target, ...overrides }) },
      },
      {
        ...f.interaction,
        customId: workCardCustomId(intent.dispatchId, intent.revision, "result"),
      },
    );
    expect(f.responses[0]?.content).toContain("expired");
    expect(f.responses[0]?.content).not.toContain(intent.text);
  }
});

test("Stop cannot target a different engine session, turn or an already cancelled task", async () => {
  for (const changes of [
    { sessionId: "new-session" },
    { eveTurnId: "new-turn" },
    { outcome: "cancelled" as const },
  ]) {
    const f = stopFixture();
    await handleWorkCard(
      { ...f.deps, cancellations: { read: async () => ({ ...f.control, ...changes }) } },
      f.interaction,
    );
    expect(f.calls).toEqual([]);
  }
});
