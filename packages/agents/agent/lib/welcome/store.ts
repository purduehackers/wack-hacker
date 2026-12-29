/** @fileoverview Keep the member's recent DM context private to this welcome session. */

import { welcomeMilestones, welcomeTurns, type Db } from "@repo/shared/db";
import type { WelcomeRecord } from "@repo/shared/welcome";
import { desc, eq, lt } from "drizzle-orm";

/** Discord may resend the same action. Both inserts have stable keys. */
export async function recordWelcome(db: Db, event: WelcomeRecord, at: number) {
  const { session, turn, milestones } = event;
  const transcript =
    turn &&
    db
      .insert(welcomeTurns)
      .values({ ...turn, session, at })
      .onConflictDoNothing();
  if (!milestones.length) {
    if (transcript) await transcript;
    return;
  }
  const counts = db
    .insert(welcomeMilestones)
    .values(milestones.map((milestone) => ({ session, milestone, at, choices: turn?.choices })))
    .onConflictDoNothing();
  if (transcript) await db.batch([counts, transcript]);
  else await counts;
}

/** Only the last few turns help interpret short answers like "the second one". */
export async function recentWelcome(db: Db, session: string) {
  const rows = await db
    .select({ input: welcomeTurns.input, output: welcomeTurns.output })
    .from(welcomeTurns)
    .where(eq(welcomeTurns.session, session))
    .orderBy(desc(welcomeTurns.at))
    .limit(6);
  return rows.reverse();
}

/** Milestones carry no DM text, so this deletes only the transcript. */
export async function forgetWelcome(db: Db, session: string) {
  await db.delete(welcomeTurns).where(eq(welcomeTurns.session, session));
}

/** The retention job deletes every turn recorded before the cutoff. */
export async function pruneWelcome(db: Db, before: number) {
  await db.delete(welcomeTurns).where(lt(welcomeTurns.at, before));
}
