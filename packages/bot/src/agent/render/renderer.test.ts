import { describe, expect, test } from "bun:test";

import type { RenderEmbed, RenderIntent } from "@repo/shared/wire";
import { Result } from "better-result";
import { ButtonStyle, ComponentType, MessageFlags } from "discord.js";

import { approvalKey, approvalReceipt } from "../hitl/components.ts";
import { ANCHOR, SOURCE, card, chart, fixture } from "./renderer.fixture.ts";
import { renderWorkCard } from "./work-card.ts";

function final(embeds: readonly RenderEmbed[] = []) {
  return { text: "Here's the card.", activity: "", terminal: true, embeds };
}

describe("agent reply embeds", () => {
  test("the final reply carries its embeds and a replay does not rewrite them", async () => {
    const { renderer, state, writes } = fixture();
    expect(Result.isOk(await renderer.write(final([card])))).toBe(true);
    expect(writes.map((write) => write.method)).toEqual(["post", "patch"]);
    expect(writes[1]?.body).toEqual({ embeds: [card] });
    expect(state.embedMessageId).toBe(ANCHOR);

    expect(Result.isOk(await renderer.write(final([card])))).toBe(true);
    expect(writes).toHaveLength(2);
  });

  test("embeds that are withdrawn come off the reply, and a reply without any is left alone", async () => {
    const { renderer, writes } = fixture();
    await renderer.write(final([card]));
    await renderer.write(final());
    expect(writes.at(-1)?.body).toEqual({ embeds: [] });

    const plain = fixture();
    await plain.renderer.write(final());
    expect(plain.writes.map((write) => write.method)).toEqual(["post"]);
  });
});

describe("long Discord answers", () => {
  test("a changed answer replaces the local file even when its preview stays the same", async () => {
    const f = fixture();
    const previous = "```txt\n" + "hello ".repeat(500);
    const next = previous + "tail\n```";
    expect(Result.isOk(await f.renderer.write({ ...final(), text: previous }))).toBe(true);
    const notice = f.messages.get(ANCHOR);
    expect(notice).toContain("\n```\n\n-# Full response");
    const original = f.filenames();
    expect(Result.isOk(await f.renderer.write({ ...final(), text: next }))).toBe(true);
    expect(f.messages.get(ANCHOR)).toBe(notice);
    expect(f.filenames()).not.toEqual(original);
    expect(f.filenames()).toHaveLength(1);
    expect(new TextDecoder().decode(f.files.get(f.filenames()[0] ?? ""))).toBe(next);
    expect(f.loadArtifact).not.toHaveBeenCalled();
  });

  test("crossing the inline limit adds and removes only the Markdown file", async () => {
    const f = fixture();
    const text = "a".repeat(1_900);
    const inline = { ...final(), text, artifacts: [chart(1)] };
    expect(Result.isOk(await f.renderer.write(inline))).toBe(true);
    const original = f.filenames();
    expect(original).toHaveLength(1);
    expect(f.messages.get(ANCHOR)).toBe(text);

    expect(Result.isOk(await f.renderer.write({ ...inline, text: text + "!" }))).toBe(true);
    expect(f.filenames()).toHaveLength(2);
    expect(f.filenames().some((name) => name.endsWith(".md"))).toBe(true);

    expect(Result.isOk(await f.renderer.write(inline))).toBe(true);
    expect(f.filenames()).toEqual(original);
    expect(f.messages.get(ANCHOR)).toBe(text);
    expect(f.loadArtifact).toHaveBeenCalledTimes(1);
  });

  test("the Markdown file shares a single upload with charts and preserves the embed and approval history", async () => {
    const f = fixture();
    const text = "A".repeat(11_995) + " end!";
    const waiting = {
      terminal: false,
      activity: "Working",
      text,
      notice: "Please approve",
      components: [
        {
          type: ComponentType.ActionRow,
          components: [
            {
              type: ComponentType.Button,
              style: ButtonStyle.Primary,
              label: "Approve",
              custom_id: "approve",
            },
          ],
        },
      ],
    } satisfies Parameters<typeof f.renderer.write>[0];
    expect(Result.isOk(await f.renderer.write(waiting))).toBe(true);
    const prompt = f.state.hitlMessageId;
    expect(prompt).toBeDefined();
    expect(f.upload).not.toHaveBeenCalled();
    const frame = { ...final([card]), text, artifacts: [chart(1)] };
    expect(Result.isOk(await f.renderer.write(frame))).toBe(true);
    expect(f.messages.size).toBe(2);
    expect(f.messages.get(prompt ?? "")).toBe("Please approve");
    expect(f.state.hitlMessageId).toBeUndefined();
    expect(f.writes.filter((w) => w.id === prompt).at(-1)?.body).toEqual({ components: [] });
    expect(f.state.embedMessageId).toBe(ANCHOR);
    expect(f.messages.get(ANCHOR)?.length).toBeLessThanOrEqual(1_900);
    expect(f.upload).toHaveBeenCalledTimes(1);
    expect(f.filenames()).toHaveLength(2);
    expect(f.filenames().some((name) => name.endsWith("chart.png"))).toBe(true);
    const markdown = f.filenames().find((name) => name.endsWith(".md"));
    expect(new TextDecoder().decode(f.files.get(markdown ?? ""))).toBe(text);
    const count = f.writes.length;
    expect(Result.isOk(await f.restart().write(frame))).toBe(true);
    expect(f.writes).toHaveLength(count);
  });
});

describe("long answer text fallback", () => {
  test("an uncertain upload is retried without sending duplicate text", async () => {
    const f = fixture();
    f.upload.mockRejectedValueOnce({ status: 503, message: "unavailable" });
    const frame = { ...final(), text: "b".repeat(5_000) };
    expect(Result.isError(await f.renderer.write(frame))).toBe(true);
    expect(f.upload).toHaveBeenCalledTimes(1);
    expect(f.messages.size).toBe(1);
    expect(f.filenames()).toEqual([]);
    expect(f.messages.get(ANCHOR)).not.toContain("attached");

    expect(Result.isOk(await f.restart().write(frame))).toBe(true);
    expect(f.upload).toHaveBeenCalledTimes(2);
    expect(f.nonces).toHaveLength(1);
    expect(f.filenames()).toHaveLength(1);
    expect(f.filenames()[0]).toEndWith(".md");
  });

  test("upload rejection falls back to the entire answer without reusing the approval nonce", async () => {
    const f = fixture();
    const waiting = { ...final(), terminal: false, notice: "Please approve" };
    expect(Result.isOk(await f.renderer.write(waiting))).toBe(true);
    const prompt = f.state.hitlMessageId;
    expect(prompt).toBeDefined();
    f.upload.mockRejectedValueOnce({ status: 413, message: "upload too large" });
    const text = "x" + "🟩".repeat(5_997) + " tail";
    const frame = { ...final(), text };
    expect(Result.isOk(await f.renderer.write(frame))).toBe(true);
    expect(f.upload).toHaveBeenCalledTimes(1);
    const chunks = [...f.messages].filter(([id]) => id !== prompt).map(([, value]) => value);
    expect(chunks.join("")).toBe(text);
    expect([...f.messages.values()].every((s) => s.length <= 1_900 && s.isWellFormed())).toBe(true);
    expect(f.nonces.every((nonce) => nonce.length <= 25)).toBe(true);
    expect(new Set(f.nonces).size).toBe(f.nonces.length);
    const count = f.writes.length;
    expect(Result.isOk(await f.restart().write(frame))).toBe(true);
    expect(f.writes).toHaveLength(count);
  });

  test("rejected combined uploads still deliver charts and embeds with the text", async () => {
    const f = fixture();
    f.upload.mockRejectedValueOnce({ status: 413, message: "upload too large" });
    const text = "A".repeat(2_500);
    const frame = { ...final([card]), text, artifacts: [chart(1)] };
    expect(Result.isOk(await f.renderer.write(frame))).toBe(true);
    expect(f.upload).toHaveBeenCalledTimes(2);
    expect(f.filenames()).toHaveLength(1);
    expect(f.filenames()[0]).toEndWith("chart.png");
    expect(f.state.embedMessageId).toBe(ANCHOR);
    expect([...f.messages.values()].join("")).toBe(text);
  });

  test("replacing a deleted continuation keeps the anchor and survives a lost receipt", async () => {
    const f = fixture();
    f.upload.mockRejectedValueOnce({ status: 413, message: "upload too large" });
    const frame = { ...final(), text: "a".repeat(2_400) };
    expect(Result.isOk(await f.renderer.write(frame))).toBe(true);
    const deleted = f.state.overflow[0]?.messageId;
    if (!deleted) return expect.unreachable("Missing continuation");
    f.messages.delete(deleted);
    const updated = { ...frame, text: frame.text + "!" };
    const missing = { status: 404, message: "unknown message" };
    f.beforePatch.mockRejectedValueOnce(missing);
    f.afterPost.mockRejectedValueOnce(new Error("lost receipt"));
    expect(Result.isError(await f.renderer.write(updated))).toBe(true);
    expect(f.state.overflow[0]?.messageId).toBe(deleted);
    f.beforePatch.mockRejectedValueOnce(missing);
    expect(Result.isOk(await f.restart().write(updated))).toBe(true);
    expect(f.nonces[2]).not.toBe(f.nonces[1]);
    expect(f.nonces[3]).toBe(f.nonces[2]);
    expect(f.messages.size).toBe(2);
    expect(f.messages.get(ANCHOR)).toBe(updated.text.slice(0, 1_900));
    expect([...f.messages.values()].join("")).toBe(updated.text);
  });

  test("a channel that forbids all files still gets the answer and embeds", async () => {
    const f = fixture();
    f.upload.mockRejectedValue({ status: 403, message: "no file permission" });
    const text = "A".repeat(2_500);
    const frame = { ...final([card]), text, artifacts: [chart(1)] };
    expect(Result.isError(await f.renderer.write(frame))).toBe(true);
    expect(f.filenames()).toHaveLength(0);
    expect(f.state.embedMessageId).toBe(ANCHOR);
    expect([...f.messages.values()].join("")).toBe(text);
  });

  test("ten charts keep every attachment slot and the complete reply appears as text", async () => {
    const f = fixture();
    const text = "x".repeat(11_996) + "done";
    const artifacts = Array.from({ length: 10 }, (_, i) => chart(i));
    expect(Result.isOk(await f.renderer.write({ ...final(), text, artifacts }))).toBe(true);
    expect(f.filenames()).toHaveLength(10);
    expect(f.filenames().every((name) => name.endsWith("chart.png"))).toBe(true);
    expect([...f.messages.values()].join("")).toBe(text);
  });
});

function workCardFrame(text: string, revision: number, phase: RenderIntent["phase"]) {
  const intent: RenderIntent = {
    dispatchId: "d82fd8e7-12de-44c0-b052-70b645238dce",
    continuationKey: "1300000000000000001",
    sessionId: "session",
    eveTurnId: "turn",
    messageId: SOURCE,
    revision,
    text,
    phase,
    activity: "",
    footer: "`internal` · 9.7s · 12,355 tokens",
  };
  const target = {
    ...intent,
    channelId: intent.continuationKey,
    authChannelId: intent.continuationKey,
    requesterUserId: "1300000000000000003",
  };
  return {
    text,
    terminal: phase !== "streaming",
    activity: "",
    card: renderWorkCard({ intent, target, title: "Compare Hack Nights" }),
  };
}

test("a restarted gateway waits for Eve before replacing the approval with a receipt", async () => {
  const receipt = {
    userId: SOURCE,
    prompt: "Allow Wack Hacker to publish **Demo**?",
    approved: true,
  };
  let status: "forwarding" | "accepted" = "forwarding";
  const f = fixture(async () =>
    Result.ok({ status, revision: 1, requestId: "decision", interactionId: SOURCE, receipt }),
  );
  const frame = {
    ...workCardFrame("Checking the event", 1, "streaming"),
    components: [
      {
        type: ComponentType.Container as const,
        components: [{ type: ComponentType.TextDisplay as const, content: receipt.prompt }],
      },
    ],
    hitlKey: approvalKey("decision"),
  };
  expect(Result.isOk(await f.renderer.write(frame))).toBe(true);
  const id = f.state.hitlMessageId;
  expect(f.writes.at(-1)?.body).toMatchObject({ flags: MessageFlags.IsComponentsV2 });
  expect(Result.isError(await f.restart().write(final()))).toBe(true);
  expect(f.writes.filter((w) => w.id === id)).toHaveLength(1);
  status = "accepted";
  expect(Result.isOk(await f.restart().write(final()))).toBe(true);
  expect(f.writes.filter((w) => w.id === id).at(-1)?.body).toMatchObject({
    components: [approvalReceipt(receipt)],
    allowed_mentions: { parse: [] },
  });
});

describe("Discord Components V2 recovery", () => {
  test("a converted answer preserves the work card buttons, links, files and original reactions", async () => {
    const f = fixture();
    await f.renderer.write(workCardFrame("Looking up results", 1, "streaming"));
    f.reactions.set(ANCHOR, ["⭐"]);
    const answer = workCardFrame("Read [the notes](https://purduehackers.com/).", 2, "completed");
    expect(
      Result.isOk(await f.recovering().write({ ...answer, artifacts: [chart(1)], embeds: [card] })),
    ).toBe(true);
    expect(f.messages.get(ANCHOR)).toContain("https://purduehackers.com/");
    expect(f.messages.get(ANCHOR)).toContain("https://commit.purduehackers.com/@rayhanadev");
    expect(f.controls.get(ANCHOR)).toMatchObject([
      { type: ComponentType.TextDisplay },
      ...answer.card.components,
      { type: ComponentType.File, file: { url: `attachment://${f.filenames()[0]}` } },
    ]);
    expect(f.writes.at(-1)?.body).toMatchObject({
      flags: MessageFlags.IsComponentsV2,
      embeds: [],
      allowed_mentions: { parse: [] },
    });
    expect(f.reactions.get(ANCHOR)).toEqual(["⭐"]);
    expect(f.messages.size).toBe(1);
    expect(f.deleted).toEqual([]);
    expect(f.nonces).toHaveLength(1);
    expect(Result.isError(await f.rest.editMessage(f.channelId, ANCHOR, "delayed"))).toBe(true);
    expect(f.messages.get(ANCHOR)).toContain(answer.card.text);
  });

  test("a long converted reply still offers its Markdown file and full result button", async () => {
    const f = fixture();
    await f.renderer.write(workCardFrame("Working", 1, "streaming"));
    const result = workCardFrame("detailed result ".repeat(250), 2, "completed");
    expect(Result.isOk(await f.recovering().write(result))).toBe(true);
    expect(f.filenames()[0]).toEndWith("response.md");
    expect(f.messages.size).toBe(1);
    expect(f.controls.get(ANCHOR)).toMatchObject([
      { type: ComponentType.TextDisplay, content: result.card.text },
      ...result.card.components,
      { type: ComponentType.File },
    ]);
  });

  test("an ordinary final edit needs neither conversion nor background readback", async () => {
    const f = fixture();
    await f.renderer.write(workCardFrame("Working", 1, "streaming"));
    await f.renderer.write(workCardFrame("Finished", 2, "completed"));
    expect(f.flags.get(ANCHOR)).toBe(0);
    expect(f.beforeRead).not.toHaveBeenCalled();
    expect(f.state.sealed).toBeUndefined();
  });
});

describe("Discord work card recovery", () => {
  test("a deleted streaming card gets one new nonce even if the replacement acknowledgement is lost", async () => {
    const f = fixture();
    const frame = workCardFrame("Checking the list", 1, "streaming");
    expect(Result.isOk(await f.renderer.write(frame))).toBe(true);
    f.messages.delete(ANCHOR);
    f.beforePatch.mockRejectedValueOnce({ status: 404 });
    f.afterPost.mockRejectedValueOnce({ status: 503 });
    const update = workCardFrame("Checking the follow-up", 2, "streaming");
    expect(Result.isError(await f.renderer.write(update))).toBe(true);
    expect(f.state.anchorGeneration).toBe(1);
    expect(f.state.anchorMessageId).toBeUndefined();
    expect(Result.isOk(await f.restart().write(update))).toBe(true);
    expect(f.nonces).toHaveLength(3);
    expect(f.nonces[1]).not.toBe(f.nonces[0]);
    expect(f.nonces[2]).toEqual(f.nonces[1]);
    expect([...f.messages.values()]).toEqual([update.card.text]);
    expect(f.writes.at(-1)?.body).toMatchObject({
      components: update.card.components,
      allowed_mentions: { parse: [] },
    });
  });

  test("a missing card restores the chart, answer, embed and controls while preserving the approval record", async () => {
    const f = fixture();
    const waiting = {
      ...workCardFrame("Checking the list", 1, "streaming"),
      notice: "Please confirm this change",
      mentionUserIds: ["1300000000000000003"],
      hitlKey: "first-approval",
    };
    expect(Result.isOk(await f.renderer.write(waiting))).toBe(true);
    const prompt = f.state.hitlMessageId;
    expect(f.writes.find((w) => w.id === prompt)?.body).toMatchObject({
      allowed_mentions: { users: waiting.mentionUserIds },
    });
    f.messages.delete(ANCHOR);
    f.beforeRead.mockRejectedValueOnce({ status: 404 });
    const text = "🪿".repeat(5_996) + " The end";
    const frame = {
      ...workCardFrame(text, 2, "completed"),
      artifacts: [chart(1)],
      embeds: [card],
    };
    expect(Result.isOk(await f.renderer.write(frame))).toBe(true);
    const replacement = f.state.anchorMessageId;
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(ANCHOR);
    expect(f.state.artifactMessageId).toBe(replacement);
    expect(f.state.embedMessageId).toBe(replacement);
    expect(f.state.hitlMessageId).toBeUndefined();
    expect(f.messages.get(prompt ?? "")).toBe(waiting.notice);
    expect(f.writes.filter((w) => w.id === prompt).at(-1)?.body).toEqual({ components: [] });
    expect(f.upload).toHaveBeenCalledTimes(1);
    expect(f.filenames()).toHaveLength(2);
    expect(f.filenames().some((name) => name.endsWith("chart.png"))).toBe(true);
    const file = f.filenames().find((name) => name.endsWith(".md"));
    expect(new TextDecoder().decode(f.files.get(file ?? ""))).toBe(text);
    const anchor = f.writes.find((w) => w.id === replacement);
    expect(anchor?.body).toMatchObject({
      content: frame.card.text,
      components: frame.card.components,
      allowed_mentions: { parse: [] },
    });
    expect(frame.card.components[0]?.components.map((button) => button.label)).toEqual([
      "Full result",
      "Details",
    ]);
    const count = f.writes.length;
    expect(Result.isOk(await f.restart().write(frame))).toBe(true);
    expect(f.writes).toHaveLength(count);
  });

  test("file denial leaves every answer character in Discord and does not leak diagnostics", async () => {
    const f = fixture();
    const frame = workCardFrame("Detailed entry. ".repeat(700), 1, "completed");
    f.upload.mockRejectedValueOnce({ status: 413 });
    expect(Result.isOk(await f.renderer.write(frame))).toBe(true);
    expect([...f.messages.values()].join("")).toBe(frame.card.fullText);
    expect(frame.card.fullText).toContain(frame.text);
    expect(frame.card.fullText).not.toContain("internal");
    expect(frame.card.fullText).not.toContain("tokens");
    const count = f.writes.length;
    expect(Result.isOk(await f.restart().write(frame))).toBe(true);
    expect(f.writes).toHaveLength(count);
  });
});
