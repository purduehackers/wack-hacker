import { describe, expect, mock, spyOn, test } from "bun:test";

import { InvalidBotActiveGeneration } from "@repo/shared/bot/generation";
import { Transient } from "@repo/shared/errors";
import type { ParkedPayload, RenderArtifact, RenderEmbed, RenderIntent } from "@repo/shared/wire";
import { Result } from "better-result";

import { deliveryEmbeds, queueEmbed } from "../../agent/lib/discord/embeds.ts";
import {
  createRenderPublisher,
  type RenderPublisherDeps,
} from "../../agent/lib/discord/render-intent.ts";

const intent: RenderIntent = {
  dispatchId: "c46bc075-a794-42b3-bf7f-031b406d31b9",
  continuationKey: "1463772489380401310",
  messageId: "1571732555932111022",
  sessionId: "test-session",
  eveTurnId: "turn_0",
  revision: 1,
  phase: "completed",
  text: "Chart attached.",
  activity: "",
};
const parked: ParkedPayload = {
  dispatchId: intent.dispatchId,
  continuationKey: intent.continuationKey,
  messageId: intent.messageId,
  sessionId: intent.sessionId,
  eveTurnId: intent.eveTurnId,
};
const files: RenderArtifact[] = ["png", "svg", "csv"].map((extension, index) => ({
  id: String(index + 1).repeat(32),
  filename: `chart.${extension}`,
  mediaType: extension === "csv" ? "text/csv" : `image/${extension}`,
  bytes: 100,
  sha256: "a".repeat(64),
  description: "Test chart",
}));

function fixture(
  artifacts?: RenderPublisherDeps["artifacts"],
  embeds?: RenderPublisherDeps["embeds"],
) {
  const publications: RenderIntent[] = [];
  const settled: RenderIntent[] = [];
  const publisher = createRenderPublisher({
    store: {
      publish: async (frame) => {
        publications.push(frame);
        return { accepted: true, shouldWake: false };
      },
      settleAndPark: async (frame, payload) => {
        expect(payload).toEqual(parked);
        settled.push(frame);
        return frame.revision;
      },
    },
    artifacts,
    embeds,
    botUrl: async () => Result.ok("https://example.com"),
    botSecret: "fixture",
  });
  return { publisher, publications, settled };
}

describe("Discord chart completion", () => {
  test("the final parked frame retains files from a completed publication", async () => {
    const { publisher, publications, settled } = fixture(async () => Result.ok(files));
    expect(await publisher.publish(intent)).toEqual(
      Result.ok({ accepted: true, shouldWake: false }),
    );
    expect(await publisher.settleAndPark({ ...intent, revision: 2 }, parked)).toEqual(Result.ok(2));
    expect(publications[0]?.artifacts).toEqual(files);
    expect(settled[0]?.artifacts).toEqual(files);
  });

  test("completion can attach files without any earlier completed publication", async () => {
    const { publisher, settled } = fixture(async () => Result.ok(files));
    expect(await publisher.settleAndPark(intent, parked)).toEqual(Result.ok(1));
    expect(settled[0]?.artifacts).toEqual(files);
  });

  test("disabled delivery and failed turns do not attach files", async () => {
    const disabled = fixture();
    expect(await disabled.publisher.settleAndPark(intent, parked)).toEqual(Result.ok(1));
    expect(disabled.settled[0]?.artifacts).toBeUndefined();
    const load = mock(async () => Result.ok(files));
    const failed = fixture(load);
    expect(await failed.publisher.settleAndPark({ ...intent, phase: "failed" }, parked)).toEqual(
      Result.ok(1),
    );
    expect(load).not.toHaveBeenCalled();
    expect(failed.settled[0]?.artifacts).toBeUndefined();
  });

  test("missing files block publication but still let the conversation park safely", async () => {
    const error = new Transient({ operation: "load files", detail: "private storage error" });
    const { publisher, publications, settled } = fixture(async () => Result.err(error));
    expect(await publisher.publish(intent)).toEqual(Result.err(error));
    expect(publications).toHaveLength(0);
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    expect(await publisher.settleAndPark(intent, parked)).toEqual(Result.ok(1));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(settled[0]?.phase).toBe("failed");
    expect(settled[0]?.artifacts).toBeUndefined();
    expect(settled[0]?.text).not.toContain("private");
    expect(settled[0]?.text).toContain("attachments");
  });

  test("retrying a lost Redis response reuses the same terminal frame", async () => {
    const artifacts = mock(async () => Result.ok(files));
    const settle = mock(async (frame: RenderIntent) => frame.revision).mockRejectedValueOnce(
      new Transient({ operation: "read Redis response", detail: "connection lost" }),
    );
    const publisher = createRenderPublisher({
      store: {
        publish: async () => ({ accepted: true, shouldWake: false }),
        settleAndPark: settle,
      },
      artifacts,
      botUrl: async () => Result.ok("https://example.com"),
      botSecret: "fixture",
    });
    expect(await publisher.settleAndPark(intent, parked)).toEqual(Result.ok(1));
    expect(artifacts).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(settle.mock.calls[0]?.[0]).toBe(settle.mock.calls[1]?.[0]);
  });

  test("a failed bot lookup leaves the accepted publication available for recovery", async () => {
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const saved = { accepted: true, shouldWake: true };
    const publisher = createRenderPublisher({
      store: { publish: async () => saved, settleAndPark: async (frame) => frame.revision },
      botUrl: async () => Result.err(new InvalidBotActiveGeneration("expired")),
      botSecret: "fixture",
    });
    expect(await publisher.publish(intent)).toEqual(Result.ok(saved));
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("Discord reply embeds", () => {
  const card: RenderEmbed = { title: "Wack Hacker", description: "Day 3 of 22" };

  test("queued cards retain order across decoded values and JSON strings", async () => {
    const next = { title: "Next" };
    const redis = {
      eval: async () => [
        { at: 2, embed: next },
        "bad JSON",
        JSON.stringify({ at: 1, embed: card }),
      ],
    };
    expect(await deliveryEmbeds(redis, intent.dispatchId)).toEqual(Result.ok([card, next]));
  });

  test("invalid cards never reach Redis", async () => {
    const redis = { eval: mock(async () => 1) };
    const oversized = { title: "x".repeat(300) };
    expect((await queueEmbed(redis, intent.dispatchId, "key", oversized)).isErr()).toBe(true);
    expect(redis.eval).not.toHaveBeenCalled();
  });

  test("a completed reply carries the embeds its tools queued", async () => {
    const { publisher, settled } = fixture(undefined, async () => Result.ok([card]));
    expect(await publisher.settleAndPark(intent, parked)).toEqual(Result.ok(1));
    expect(settled[0]?.embeds).toEqual([card]);
    expect(settled[0]?.artifacts).toBeUndefined();
  });

  test("an unreadable embed queue still lets the reply render", async () => {
    using warn = spyOn(console, "warn").mockImplementation(() => {});
    const { publisher, settled } = fixture(
      async () => Result.ok(files),
      async () =>
        Result.err(new Transient({ operation: "read reply embeds", detail: "Redis is down" })),
    );
    expect(await publisher.settleAndPark(intent, parked)).toEqual(Result.ok(1));
    expect(settled[0]?.artifacts).toEqual(files);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(settled[0]?.embeds).toBeUndefined();
  });
});
