/** @fileoverview Exercise Buffer's schema boundaries, replay journal and pagination without a live account. */
import { describe, expect, mock, test } from "bun:test";

import { Transient } from "@repo/shared/errors";
import { wireNull } from "@repo/shared/json";
import { Result } from "better-result";

import {
  CreatePostInputSchema,
  PostsInputSchema,
  TagComparatorSchema,
  editPostArguments,
} from "../../agent/subagents/buffer/lib/inputs.ts";
import { paginateBuffer } from "../../agent/subagents/buffer/lib/pagination.ts";
import { executeOnce } from "../../agent/subagents/buffer/lib/replay.ts";
import type { MutationJournal } from "../../agent/subagents/buffer/lib/replay.ts";
import {
  assertOrganizationScope,
  mutationErrors,
} from "../../agent/subagents/buffer/lib/results.ts";
import type { BufferResult } from "../../agent/subagents/buffer/lib/results.ts";
import { bufferSchema, operationDocument } from "../../agent/subagents/buffer/lib/schema.ts";

const success: BufferResult = {
  ok: true,
  operation: "createPost",
  data: { __typename: "PostActionSuccess", post: { id: "saved" } },
  errors: [],
};
function journal() {
  let record: Awaited<ReturnType<MutationJournal["previous"]>>;
  return {
    start: async () => {
      if (record) return false;
      record = { inputHash: "same-input", status: "started", result: wireNull };
      return true;
    },
    previous: async () => record,
    finish: async (value: BufferResult) => {
      record = { inputHash: "same-input", status: "completed", result: JSON.stringify(value) };
    },
  } satisfies MutationJournal;
}

describe("Buffer contract and boundaries", () => {
  test("every public operation has a valid default GraphQL document", () => {
    let count = 0;
    for (const root of [bufferSchema.getQueryType(), bufferSchema.getMutationType()]) {
      for (const field of Object.values(root?.getFields() ?? {})) {
        const variables = Object.fromEntries(field.args.map((arg) => [arg.name, {}]));
        const operation = operationDocument(field.name, variables);
        expect(operation).toMatchObject({
          status: "ok",
          value: { document: expect.stringContaining(field.name) },
        });
        count += 1;
      }
    }
    expect(count).toBe(49);
  });
  test("rejects selections that escape their root or reference unknown fields", () => {
    for (const selection of [
      'id } channels(input: {organizationId: "foreign"}) { id',
      "nonexistentField",
      "{",
    ]) {
      expect(operationDocument("account", {}, selection)).toMatchObject({
        status: "error",
        error: { _tag: "InvalidInput" },
      });
    }
    expect(Result.isError(operationDocument("imaginary", {}))).toBe(true);
  });
  test("bounds selection depth and total fields before GraphQL validation", () => {
    for (const selection of ["id ".repeat(1501), "nested { ".repeat(12) + "id" + " }".repeat(12)]) {
      expect(operationDocument("account", {}, selection)).toMatchObject({
        error: {
          _tag: "InvalidInput",
          issues: ["Buffer selection exceeds 12 levels or 1500 fields"],
        },
      });
    }
  });
  test("ID-only operations cannot use a key with unconfigured memberships", () => {
    expect(Result.isOk(assertOrganizationScope(["permitted"], ["permitted"]))).toBe(true);
    expect(Result.isError(assertOrganizationScope(["permitted", "foreign"], ["permitted"]))).toBe(
      true,
    );
    expect(Result.isError(assertOrganizationScope([], ["permitted"]))).toBe(true);
  });
  test("non-null fields with provider defaults allow omission but reject explicit null", () => {
    expect(TagComparatorSchema.safeParse({ in: ["tag"] }).success).toBe(true);
    expect(TagComparatorSchema.safeParse({ in: ["tag"], isEmpty: wireNull }).success).toBe(false);
    expect(CreatePostInputSchema.shape.needsApproval.safeParse(undefined).success).toBe(true);
    expect(CreatePostInputSchema.shape.needsApproval.safeParse(wireNull).success).toBe(false);
  });
  test("preserves explicit null while omitted fields stay omitted", () => {
    const absent = PostsInputSchema.parse({ organizationId: "org" });
    const cleared = PostsInputSchema.parse({ organizationId: "org", filter: wireNull });
    expect(Object.hasOwn(absent, "filter")).toBe(false);
    expect(cleared.filter).toBeNull();
    expect(editPostArguments.safeParse({ input: { id: "post", imaginary: true } }).success).toBe(
      false,
    );
  });
  test("finds partial failure unions even under an otherwise successful payload", () => {
    expect(
      mutationErrors({
        __typename: "PromotionSuccess",
        posts: [{ id: "saved" }],
        failures: [{ __typename: "PostInvalidInputError", message: "Missing channel" }],
      }),
    ).toEqual(["Missing channel"]);
  });
});

describe("mutation replay", () => {
  test("a completed retry returns its saved result without executing", async () => {
    const store = journal();
    const run = mock(async () => Result.ok(success));
    expect(await executeOnce("same-input", store, run)).toEqual(Result.ok(success));
    expect(await executeOnce("same-input", store, run)).toEqual(Result.ok(success));
    expect(await executeOnce("changed", store, run)).toMatchObject({
      error: { _tag: "RecoveryRequired", detail: "Buffer replay input changed" },
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
  test("lost mutation response never automatically repeats the write", async () => {
    const store = journal();
    const timeout = new Transient({
      operation: "Buffer",
      detail: "timeout after upstream accepted",
    });
    const lost = mock(async () => Result.err(timeout));
    expect(await executeOnce("same-input", store, lost)).toMatchObject({
      error: { _tag: "RecoveryRequired", detail: expect.stringContaining("timeout") },
    });
    expect(await executeOnce("same-input", store, lost)).toMatchObject({
      error: { _tag: "RecoveryRequired", detail: expect.stringContaining("uncertain") },
    });
    expect(lost).toHaveBeenCalledTimes(1);
  });
  test("a failed receipt write blocks subsequent attempts", async () => {
    const store = {
      ...journal(),
      finish: mock().mockRejectedValue(new Error("database unavailable")),
    };
    const run = mock(async () => Result.ok(success));
    expect(await executeOnce("same-input", store, run)).toMatchObject({
      error: { _tag: "RecoveryRequired" },
    });
    expect(await executeOnce("same-input", store, run)).toMatchObject({
      error: { _tag: "RecoveryRequired" },
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
  test("corrupt completed receipts never trigger a new write", async () => {
    const store = {
      ...journal(),
      start: async () => false,
      previous: async () => ({ inputHash: "same-input", status: "completed", result: "{" }),
    };
    const run = mock(async () => Result.ok(success));
    expect(await executeOnce("same-input", store, run)).toMatchObject({
      error: { _tag: "RecoveryRequired" },
    });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("pagination", () => {
  const page = (more: boolean, cursor: string): BufferResult => ({
    ok: true,
    operation: "posts",
    data: { edges: [{ node: { id: cursor } }], pageInfo: { hasNextPage: more, endCursor: cursor } },
    errors: [],
  });
  test("bounds traversal and exposes incomplete datasets", async () => {
    const result = await paginateBuffer({}, 1, async () => Result.ok(page(true, "next")));
    expect(result).toMatchObject({ value: { complete: false } });
    const done = await paginateBuffer({}, 3, async (input) =>
      Result.ok(page(input.after === undefined, input.after ? "last" : "next")),
    );
    expect(done).toMatchObject({
      value: { complete: true, pages: [page(true, "next"), page(false, "last")] },
    });
  });
  test("stops cyclic cursors and marks upstream errors incomplete", async () => {
    const stalled = await paginateBuffer({}, 3, async () => Result.ok(page(true, "stuck")));
    expect(stalled).toMatchObject({
      error: { _tag: "UpstreamError", detail: "Buffer pagination did not advance" },
    });
    const failed = await paginateBuffer({}, 3, async () =>
      Result.ok({
        ...success,
        ok: false,
        errors: ["denied"],
      }),
    );
    expect(failed).toMatchObject({ value: { ok: false, complete: false } });
  });
  test("stops on a transport failure instead of exporting the earlier pages", async () => {
    const failure = new Transient({ operation: "Buffer", detail: "timeout" });
    const result = await paginateBuffer({}, 3, async (input) =>
      input.after ? Result.err(failure) : Result.ok(page(true, "next")),
    );
    expect(result).toEqual(Result.err(failure));
  });
  test("a cycle that returns to the caller's initial cursor cannot fetch duplicate pages", async () => {
    const next = mock(async (input: { after?: unknown }) =>
      Result.ok(page(true, input.after === "initial" ? "next" : "initial")),
    );
    const result = await paginateBuffer({ after: "initial" }, 3, next);
    expect(Result.isError(result)).toBe(true);
    expect(next).toHaveBeenCalledTimes(2);
  });
});
