/** @fileoverview Reopen the action store at every step so approval and dispatch depend on durable state. */
import { expect, mock, test } from "bun:test";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { panic } from "better-result";
import { getSimplePaths } from "xstate/graph";

import { ActionStore, actionId, type ActionRequest } from "../../agent/lib/actions.ts";
import { action } from "./action.ts";

const paths = getSimplePaths(action, { toState: (state) => state.status === "done" });
const request: ActionRequest = {
  sessionId: "session",
  turnId: "turn",
  callId: "call",
  interactionId: "interaction",
  principalId: "100000000000000001",
  destination: "100000000000000002",
  provider: "memory",
  tool: "review_memory",
  risk: "write",
  args: { decision: "approve" },
  revision: 1,
  expiresAt: 60_000,
};
const allow = async () => true;
const deny = async () => false;
const receipt = { status: "confirmed", providerReceipt: "provider-1" } as const;
const failure = { status: "failed" } as const;

function fixture() {
  const db = createClient({ url: "file::memory:" });
  let now = 1000;
  return {
    db,
    open: () => new ActionStore(db, () => now),
    expire() {
      now = request.expiresAt;
    },
    async status() {
      const result = await db.execute("SELECT status FROM action_records");
      expect(result.rows).toHaveLength(1);
      return result.rows[0]?.status;
    },
    [Symbol.dispose]() {
      db.close();
    },
  };
}

test("all approval paths reach a terminal receipt", () => {
  expect(paths).toHaveLength(13);
  expect(new Set(paths.map(({ state }) => state.value))).toEqual(
    new Set(["denied", "expired", "invalidated", "confirmed", "failed"]),
  );
});

for (const { steps } of paths) {
  const trace = steps.slice(1);
  test("libSQL action follows " + trace.map(({ event }) => event.type).join(" → "), async () => {
    using box = fixture();
    const migration = join(import.meta.dir, "../../migrations/0004_operations.sql");
    await box.db.executeMultiple(await Bun.file(migration).text());
    const blocked = mock(async () => ({ status: "unknown" }) as const);
    const id = actionId(request);
    const sends: string[] = [];
    const observed = [];
    for (const { event, state } of trace) {
      const store = box.open();
      const type = event.type;
      switch (type) {
        case "submit":
        case "block":
          await store.propose(request, type === "submit" ? allow : deny);
          break;
        case "approve":
        case "reject":
          await store.decide(request, request.principalId, type === "approve", allow);
          break;
        case "revise":
          await store.decide({ ...request, revision: 2 }, request.principalId, true, allow);
          break;
        case "edit":
          await store.dispatch({ ...request, args: { decision: "reject" } }, allow, blocked);
          break;
        case "revoke":
          await store.dispatch(request, deny, blocked);
          break;
        case "cancel":
          await store.invalidateTurn(request.sessionId, request.turnId);
          break;
        case "expire":
          box.expire();
          await store.recover();
          break;
        case "dispatch":
          // The provider sees the reservation before its response can commit a receipt.
          continue;
        case "confirm":
        case "fail":
        case "timeout":
          await store.dispatch(request, allow, async (key) => {
            sends.push(key);
            observed.push(await box.status());
            await box.open().dispatch(request, allow, blocked);
            if (type === "timeout") return { status: "unknown" };
            return type === "confirm" ? receipt : failure;
          });
          break;
        case "found":
        case "absent":
          await store.reconcile(id, type === "found" ? receipt : failure);
          break;
        default:
          return panic("Unhandled action event: " + type);
      }
      observed.push(await box.status());
      if (state.matches("pending")) await store.decide(request, "100000000000000003", true, allow);
      if (!state.can({ type: "dispatch" })) {
        await box.open().dispatch(request, allow, blocked);
        expect(await box.status()).toBe(state.value);
      }
    }
    expect(observed).toEqual(trace.map(({ state }) => state.value));
    expect(sends).toEqual(trace.some(({ state }) => state.matches("executing")) ? [id] : []);
    expect(blocked).not.toHaveBeenCalled();
  });
}
