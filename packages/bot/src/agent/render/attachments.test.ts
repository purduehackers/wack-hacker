import { describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";

import { Transient } from "@repo/shared/errors";
import { Result } from "better-result";

import {
  fitsReply,
  markdownReply,
  synchronizeAttachments,
  type AttachmentSync,
} from "./attachments.ts";

const body = Buffer.from("test attachment");
const descriptor = {
  id: "a".repeat(32),
  filename: "chart.png",
  mediaType: "image/png",
  bytes: body.length,
  sha256: createHash("sha256").update(body).digest("hex"),
};

function fixture() {
  let attachments: Array<{ id: string; filename: string }> = [];
  let writes = 0;
  let downloads = 0;
  const confirmation = mock(async () => ({ attachments }));
  const rest: AttachmentSync["rest"] = {
    get: async () => ({ attachments }),
    patch: async () => {
      writes += 1;
      attachments = [
        { id: "discord-attachment", filename: `wack-${descriptor.id}-${descriptor.filename}` },
      ];
      return confirmation();
    },
  };
  const options: AttachmentSync = {
    rest,
    channelId: "channel",
    messageId: "anchor",
    artifacts: [descriptor],
    load: async () => {
      downloads += 1;
      return Result.ok(body);
    },
    beforeWrite: async () => true,
  };
  return {
    options,
    counts: () => ({ writes, downloads }),
    confirmation,
  };
}

describe("Discord attachment recovery", () => {
  test("a replay or restart reuses existing Discord attachments", async () => {
    const setup = fixture();
    expect(await synchronizeAttachments(setup.options)).toEqual(Result.ok(["discord-attachment"]));
    expect(await synchronizeAttachments(setup.options)).toEqual(Result.ok(["discord-attachment"]));
    expect(setup.counts()).toEqual({ writes: 1, downloads: 1 });
  });
  test("lost upload response is recovered without a duplicate upload", async () => {
    const setup = fixture();
    setup.confirmation.mockRejectedValueOnce(
      new Error("connection lost after Discord saved the file"),
    );
    const result = await synchronizeAttachments(setup.options);
    expect(Result.isError(result) && result.error.message).toContain("connection lost");
    expect(await synchronizeAttachments(setup.options)).toEqual(Result.ok(["discord-attachment"]));
    expect(setup.counts().writes).toBe(1);
  });
  test("a partial confirmation cannot advance the projection", async () => {
    const setup = fixture();
    setup.confirmation.mockResolvedValueOnce({ attachments: [] });
    const result = await synchronizeAttachments(setup.options);
    expect(Result.isError(result) && result.error.message).toContain("full attachment list");
    expect(await synchronizeAttachments(setup.options)).toEqual(Result.ok(["discord-attachment"]));
    expect(setup.counts().writes).toBe(1);
  });
  test("the upload budget counts encoded bytes, including the local Markdown file", () => {
    const chart = { ...descriptor, bytes: 8_000_000 };
    const batch = [
      chart,
      { ...chart, id: "b".repeat(32) },
      { ...chart, id: "c".repeat(32), bytes: chart.bytes - 4 },
    ];
    const first = markdownReply("🟩");
    const second = markdownReply("🟩!");
    expect(fitsReply([...batch, first.descriptor])).toBe(true);
    expect(fitsReply([...batch, second.descriptor])).toBe(false);
    expect(first.descriptor.id).not.toBe(second.descriptor.id);
  });
  test("stale leases and corrupted bytes cannot write to Discord", async () => {
    const setup = fixture();
    const stale = await synchronizeAttachments({
      ...setup.options,
      beforeWrite: async () => false,
    });
    expect(Result.isError(stale) && stale.error.message).toContain("lease lost");
    const corrupt = await synchronizeAttachments({
      ...setup.options,
      load: async () => Result.ok(Buffer.from("corrupt")),
    });
    expect(Result.isError(corrupt) && corrupt.error.message).toContain("integrity");
    expect(setup.counts().writes).toBe(0);
  });
  test("the renderer can retry a failed artifact load without changing Discord", async () => {
    const setup = fixture();
    const error = new Transient({ operation: "fetch artifact", detail: "timeout" });
    const result = await synchronizeAttachments({
      ...setup.options,
      load: async () => Result.err(error),
    });
    expect(Result.isError(result) && result.error).toBe(error);
    expect(setup.counts().writes).toBe(0);
  });
});
