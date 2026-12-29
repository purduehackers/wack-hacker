/** @fileoverview Exercise the real Eve approval bridge and SQL receipts with simulated Discord access. */
import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { createClient } from "@libsql/client";
import { panic, Result } from "better-result";
import type { SessionInfo } from "eve/context";
import type { Interaction } from "eve/events";

import { ActionStore } from "../agent/lib/actions.ts";
import {
  applyReminder,
  reminderDecision,
  reminderProposal,
} from "../agent/lib/reminder-interaction.ts";
import * as access from "../shared/access.ts";
import * as storage from "../shared/database.ts";
import {
  listReminders,
  recoverReminders,
  reminderScope,
  type ReminderChange,
} from "../shared/reminders.ts";
import { bot, organizer, pilot, usePolicyFixture } from "./policy-fixture.ts";

usePolicyFixture();
const job = {
  action: "create",
  schedule: { type: "recurring", cron: "0 9 * * 1", timezone: "America/Indiana/Indianapolis" },
  text: "Remember to bring a charger.",
} as const;
const peer = "100000000000000010";
const subject = { ...pilot, source: "100000000000000005" };

async function fixture(cleanup: DisposableStack) {
  const before = process.env.WACK_ROUTINES;
  cleanup.defer(() => {
    if (before === undefined) delete process.env.WACK_ROUTINES;
    else process.env.WACK_ROUTINES = before;
  });
  process.env.WACK_ROUTINES = JSON.stringify({
    [pilot.parent]: { revision: 1, routines: ["reminder"] },
  });
  process.env.WACK_CHANNEL_POLICY = JSON.stringify({
    [pilot.parent]: {
      environment: "organizer",
      initiative: "assist",
      memory: "review",
      cooldownSeconds: 600,
      dailyBudget: 4,
      capabilities: ["public.read", "public.create", "organization.read", "organization.write"],
    },
  });
  const target = reminderScope(pilot.owner, pilot.parent);
  if (!target) return panic("Missing test scope");
  const db = cleanup.adopt(createClient({ url: "file::memory:" }), (client) => client.close());
  for (const file of ["0004_operations", "0005_routines", "0011_reminders"])
    await db.executeMultiple(
      await Bun.file(join(import.meta.dir, "../migrations/" + file + ".sql")).text(),
    );
  const check = spyOn(access, "recheckCapability").mockResolvedValue(true);
  cleanup.defer(() => check.mockRestore());
  const connection = spyOn(storage, "database").mockReturnValue(db);
  cleanup.defer(() => connection.mockRestore());
  const store = new ActionStore(db);
  const session: SessionInfo = {
    id: "eve-session",
    auth: { current: organizer, initiator: organizer },
    turn: { id: "turn", sequence: 1, metadata: { source: subject.source } },
  };
  const callId = crypto.randomUUID();
  const entry: Interaction = {
    call: { callId, name: "reminder", input: job },
    status: "open",
    stepIndex: 0,
    interactionId: crypto.randomUUID(),
    turnId: session.turn.id,
    request: { kind: "approval", prompt: "Recurring schedule" },
  };
  const proposal = await reminderProposal(subject, entry, session.id, Date.now() + 60_000);
  if (proposal === "closed" || proposal === "unavailable") return panic("Missing approval");
  const { interactionId } = entry;
  const responder = {
    ...organizer,
    attributes: { ...organizer.attributes, approvalInteraction: interactionId },
  };
  return {
    db,
    check,
    proposal,
    store,
    responder,
    propose: (change: ReminderChange) =>
      reminderProposal(
        subject,
        {
          ...entry,
          interactionId: crypto.randomUUID(),
          call: { callId: crypto.randomUUID(), name: "reminder", input: change },
        },
        session.id,
        Date.now() + 60_000,
      ),
    respond: (
      decision: "approve" | "deny",
      principal = responder,
      toolInput: ReminderChange = job,
    ) =>
      reminderDecision(
        { id: session.id, turn: session.turn, initiator: organizer },
        { callId, interactionId, principal: organizer, toolInput, toolName: "reminder" },
        { principal, decision },
      ),
    decide: (approve: boolean, actor = pilot.owner) =>
      store.decide(proposal.input, actor, approve, proposal.check),
    apply: (change: ReminderChange = job) =>
      applyReminder(session, callId, change, new AbortController().signal),
    revise: (id: string, change: ReminderChange) =>
      applyReminder(session, id, change, new AbortController().signal),
    list: () => listReminders(db, target, Date.now()),
  };
}

test.serial(
  "a schedule requires a bound approval and cannot run from another organizer’s click",
  async () => {
    using cleanup = new DisposableStack();
    const box = await fixture(cleanup);
    expect(box.proposal.text).toContain(job.text);
    expect(box.proposal.text).toContain(pilot.parent);
    expect(box.proposal.text).toContain(job.schedule.cron);
    expect(box.proposal.text).toContain(job.schedule.timezone);
    expect(Result.isError(await box.decide(true, peer))).toBe(true);
    expect(await box.apply()).toEqual({ status: "failed" });
    expect(await box.list()).toEqual([]);
    expect(await box.decide(true)).toMatchObject({ value: { status: "authorized" } });
    const saved = await box.apply();
    expect(saved.status).toBe("confirmed");
    expect(await box.apply()).toEqual(saved);
    expect(await box.list()).toMatchObject([{ revision: 1, status: "active", text: job.text }]);
    box.check.mockResolvedValue(false);
    expect(await box.apply()).toEqual({ status: "failed" });
  },
);

test.serial("edit and cancel show the exact post and reject superseded revisions", async () => {
  using cleanup = new DisposableStack();
  const box = await fixture(cleanup);
  await box.decide(true);
  await box.apply();
  const [first] = await box.list();
  if (!first) return panic("Missing scheduled post");
  const edit = {
    ...job,
    action: "edit",
    id: first.id,
    revision: 1,
    text: "Bring the printer.",
  } as const;
  const update = await box.propose(edit);
  if (update === "closed" || update === "unavailable") return panic("Missing edit approval");
  expect(update.text).toContain(job.text);
  expect(update.text).toContain(edit.text);
  await box.store.decide(update.input, pilot.owner, true, update.check);
  expect((await box.revise(update.input.callId, edit)).status).toBe("confirmed");
  const cancel = { action: "cancel", id: first.id, revision: 2 } as const;
  expect(await box.propose({ ...cancel, revision: 1 })).toBe("closed");
  const removal = await box.propose(cancel);
  if (removal === "closed" || removal === "unavailable") return panic("Missing cancellation");
  expect(removal.text).toContain(edit.text);
  expect(removal.text).not.toContain(job.text);
  await box.store.decide(removal.input, pilot.owner, true, removal.check);
  expect((await box.revise(removal.input.callId, cancel)).status).toBe("confirmed");
  expect(await box.list()).toMatchObject([{ status: "cancelled", revision: 3 }]);
});

for (const choice of ["approve", "deny"] as const)
  test.serial("Eve can only resume the matching reminder decision to " + choice, async () => {
    using cleanup = new DisposableStack();
    const box = await fixture(cleanup);
    const { responder } = box;
    expect(await box.respond(choice)).toBe(false);
    await box.decide(choice === "approve");
    expect(await box.respond(choice)).toBe(true);
    expect(await box.respond(choice === "deny" ? "approve" : "deny")).toBe(false);
    expect(await box.respond(choice, { ...responder, principalId: peer })).toBe(false);
    expect(await box.respond(choice, responder, { ...job, text: "Mismatched" })).toBe(false);
    const attributes = { ...responder.attributes, approvalInteraction: "other" };
    expect(await box.respond(choice, { ...responder, attributes })).toBe(false);
  });

for (const cause of [
  "denied",
  "access lost",
  "changed content",
  "changed time",
  "policy changed",
] as const)
  test.serial("a reminder cannot use an old approval after " + cause, async () => {
    using cleanup = new DisposableStack();
    const box = await fixture(cleanup);
    await box.decide(cause !== "denied");
    if (cause === "access lost") box.check.mockResolvedValue(false);
    if (cause === "policy changed")
      process.env.WACK_ROUTINES = JSON.stringify({
        [pilot.parent]: { revision: 2, routines: ["reminder"] },
      });
    const change =
      cause === "changed content"
        ? { ...job, text: "A new message" }
        : cause === "changed time"
          ? { ...job, schedule: { ...job.schedule, cron: "0 9 * * 2" } }
          : job;
    expect((await box.apply(change)).status).not.toBe("confirmed");
    expect((await box.db.execute("SELECT * FROM reminder_versions")).rows).toEqual([]);
  });

test.serial(
  "a crash after the schedule commit can recover its receipt without a second dispatch",
  async () => {
    using cleanup = new DisposableStack();
    const box = await fixture(cleanup);
    await box.decide(true);
    await box.db.execute(
      "CREATE TRIGGER interrupt BEFORE UPDATE OF status ON action_records WHEN NEW.status='confirmed' BEGIN SELECT RAISE(ABORT,'stop'); END",
    );
    expect(await box.apply()).toEqual({ status: "unknown" });
    expect(await box.list()).toHaveLength(1);
    await box.db.execute("DROP TRIGGER interrupt");
    expect(await recoverReminders(box.db, peer, Date.now())).toBe(0);
    expect(await recoverReminders(box.db, bot, Date.now())).toBe(1);
    expect(await recoverReminders(box.db, bot, Date.now())).toBe(0);
    const listed = await box.list();
    expect(await box.apply()).toEqual({
      status: "confirmed",
      providerReceipt: listed[0]?.id + ":1",
    });
    expect(await box.list()).toEqual(listed);
  },
);
