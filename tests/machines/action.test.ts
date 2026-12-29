/** @fileoverview Reopen the action store at every step so approval and dispatch depend on durable state. */
import { expect, mock, test } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { panic, Result } from "better-result";
import { getSimplePaths } from "xstate/graph";

import { ActionStore, actionId, type ActionRequest } from "../../agent/lib/actions.ts";
import { canResume, canResumeWithAccess } from "../../agent/lib/interaction-policy.ts";
import { effectRequest } from "../../shared/effects.ts";
import { action, resume } from "./action.ts";

const paths = getSimplePaths(action, { toState: (state) => state.status === "done" });
const responses = getSimplePaths(resume, { toState: (state) => state.status === "done" });
const migrations = ["0004_operations.sql", "0008_effects.sql"];
const peer = "100000000000000003";
const scope = {
  owner: "100000000000000001",
  parent: "100000000000000002",
  source: "100000000000000004",
  thread: "100000000000000005",
  organizer: true,
};
const ids = {
  sessionId: "session",
  turnId: "turn",
  callId: "call",
  interactionId: "interaction",
  expiresAt: 60_000,
};
const review: ActionRequest = {
  ...ids,
  principalId: scope.owner,
  destination: scope.thread,
  provider: "memory",
  tool: "review_memory",
  risk: "write",
  args: { decision: "approve" },
  revision: 1,
};
const announce = { kind: "announce", content: "Doors open at 8." } as const;
const topic = { kind: "topic", previous: "Friday", topic: "Saturday" } as const;
const grant = {
  kind: "grant",
  memberId: "100000000000000006",
  roleId: "100000000000000007",
} as const;
const role = effectRequest(scope, grant, ids);
const cases = [
  { name: "memory", request: review, edit: { decision: "reject" }, actor: scope.owner },
  {
    name: "announcement",
    request: effectRequest(scope, announce, ids),
    edit: { ...announce, content: "Doors open at 9." },
    actor: scope.owner,
  },
  {
    name: "topic",
    request: effectRequest(scope, topic, ids),
    edit: { ...topic, previous: "Monday" },
    actor: scope.owner,
  },
  { name: "role", request: role, edit: { ...grant, roleId: "100000000000000008" }, actor: peer },
];
const allow = async () => true;
const deny = async () => false;
const receipt = { status: "confirmed", providerReceipt: "provider-1" } as const;
const failure = { status: "failed" } as const;

function fixture(url = "file::memory:") {
  let db = createClient({ url });
  let now = 1000;
  return {
    async migrate() {
      for (const migration of migrations) {
        const path = join(import.meta.dir, "../../migrations", migration);
        await db.executeMultiple(await Bun.file(path).text());
      }
    },
    open: () => new ActionStore(db, () => now),
    restart() {
      db.close();
      db = createClient({ url });
    },
    expire() {
      now = ids.expiresAt;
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

async function read(store: ActionStore, input: ActionRequest) {
  const result = await store.read(input);
  if (Result.isError(result)) return panic("Missing action record", result.error);
  return result.value;
}

test("the adapter assigns a risk before approval and every path ends with a receipt", () => {
  expect(cases.map(({ request }) => request.risk)).toEqual([
    "write",
    "communication",
    "write",
    "high-impact",
  ]);
  expect(paths).toHaveLength(13);
  expect(new Set(paths.map(({ state }) => state.value))).toEqual(
    new Set(["denied", "expired", "invalidated", "confirmed", "failed"]),
  );
  expect(responses).toHaveLength(10);
  expect(new Set(responses.map(({ state }) => state.value))).toEqual(
    new Set(["confirmed", "failed", "unknown", "denied", "closed"]),
  );
});

for (const { steps } of paths) {
  const trace = steps.slice(1);
  const label = trace.map(({ event }) => event.type).join(" → ");
  for (const { name, request, actor, edit } of cases) {
    test("libSQL " + name + " follows " + label, async () => {
      using box = fixture();
      await box.migrate();
      const blocked = mock(async () => ({ status: "unknown" }) as const);
      const id = actionId(request);
      const sends: string[] = [];
      const reservations: { actor: string | undefined; resume: boolean }[] = [];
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
            await store.decide(request, actor, type === "approve", allow);
            break;
          case "revise":
            await store.decide({ ...request, revision: 2 }, actor, true, allow);
            break;
          case "edit":
            await store.dispatch({ ...request, args: edit }, allow, blocked);
            break;
          case "revoke":
            await store.dispatch(request, async (id) => id !== actor, blocked);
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
              // Dispatch converts provider exceptions to unknown. Check observations outside it.
              const executing = await read(box.open(), request);
              observed.push(executing.status);
              reservations.push({ actor: executing.approverId, resume: canResume(executing) });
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
        if (state.matches("pending")) {
          const other = actor === peer ? scope.owner : peer;
          expect(await store.decide(request, other, true, allow)).toMatchObject({
            error: { reason: "forbidden" },
          });
        }
        if (!state.can({ type: "dispatch" })) {
          await box.open().dispatch(request, allow, blocked);
          expect(await box.status()).toBe(state.value);
        }
        if (request.provider === "discord") {
          const record = await read(box.open(), request);
          expect(canResume(record)).toBe(
            ["confirm", "fail", "timeout", "found", "absent", "reject"].includes(type),
          );
        }
      }
      expect(observed).toEqual(trace.map(({ state }) => state.value));
      expect(sends).toEqual(trace.some(({ state }) => state.matches("executing")) ? [id] : []);
      expect(reservations).toEqual(sends.map(() => ({ actor, resume: false })));
      expect(blocked).not.toHaveBeenCalled();
    });
  }
}

for (const { steps, state } of responses) {
  const trace = steps.slice(1).map(({ event }) => event.type);
  test("Eve recovery checks libSQL after " + trace.join(" → "), async () => {
    const tmp = await Result.tryPromise(() => mkdtempDisposable(join(tmpdir(), "wack-effect-")));
    if (Result.isError(tmp)) return panic("Could not open a disposable directory", tmp.error);
    await using dir = tmp.value;
    using box = fixture("file:" + join(dir.path, "receipt.db"));
    await box.migrate();
    const store = box.open();
    await store.propose(role, allow);
    const outcome = trace.at(-1);
    const denied = outcome === "denied";
    await store.decide(role, peer, !denied, allow);
    const send = mock(async () => {
      if (outcome === "confirmed" || outcome === "closed") return receipt;
      return outcome === "failed" ? failure : ({ status: "unknown" } as const);
    });
    if (!denied) await store.dispatch(role, allow, send);
    if (trace.includes("crash")) box.restart();
    const recovered = box.open();
    const record = await read(recovered, role);
    if (state.value === "waiting" || state.value === "crashed") return panic("Incomplete response");
    expect(record.status).toBe(state.value === "closed" ? "confirmed" : state.value);
    expect(await canResumeWithAccess(record, allow)).toBe(true);
    expect(canResume({ ...record, approverId: scope.owner })).toBe(false);
    if (state.matches("closed")) {
      for (const revoked of [scope.owner, peer]) {
        expect(await canResumeWithAccess(record, async (id) => id !== revoked)).toBe(false);
      }
      expect(await read(recovered, role)).toMatchObject(receipt);
    }
    if (state.matches("confirmed")) {
      expect(record.providerReceipt).toBe(receipt.providerReceipt);
      expect(canResume({ ...record, providerReceipt: undefined })).toBe(false);
    }
    if (state.matches("unknown")) {
      expect(canResume({ ...record, providerReceipt: "forged" })).toBe(false);
      await recovered.reconcile(record.id, failure);
      expect((await read(recovered, role)).status).toBe("failed");
      expect(state.can({ type: "failed" })).toBe(false);
    }
    await recovered.dispatch(role, allow, send);
    expect(send).toHaveBeenCalledTimes(Number(!denied));
  });
}
