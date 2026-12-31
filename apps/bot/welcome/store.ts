/** @fileoverview Turso owns the welcome journey. Each update checks the current session before it changes a milestone. */

import type { Client, InValue } from "@libsql/client";
import { httpStatusOf } from "@wack/io/errors.ts";
import { jsonCodec } from "@wack/io/json.ts";
import { Result } from "better-result";
import { z } from "zod";

export const day = 86_400_000;
export const week = 7 * day;
export const goal = z.enum(["browse", "people", "night", "build"]);
export const topic = z.enum(["software", "hardware", "design", "music", "games", "exploring"]);
const session = z.object({
  id: z.string(),
  member: z.string(),
  joined: z.int(),
  phase: z.enum(["waiting", "sending", "active", "blocked", "failed", "stopped"]),
  revision: z.int(),
  goal: goal.nullable(),
  topics: jsonCodec(z.array(topic)),
  project: z.int().nullable(),
  email_offer: z.int().nullable(),
  email_requested: z.int().nullable(),
  skipped: z.int().nullable(),
  intro: z.string().nullable(),
  suggested: z.string().nullable(),
  contact: z.string().nullable(),
  reply: z.string().nullable(),
  conversation: z.int().nullable(),
  posted: z.int().nullable(),
  reminded: z.int().nullable(),
  activity: z.int(),
  week_two: z.int().nullable(),
});
export type Session = z.output<typeof session>;
export type Profile = Pick<Session, "goal" | "topics">;

/** Recheck the join window in the same statement that claims a send. */
export class WelcomeStore {
  readonly db: Client;
  readonly bot: string;
  constructor(db: Client, bot: string) {
    this.db = db;
    this.bot = bot;
  }
  async one(sql: string, ...args: InValue[]) {
    const result = await this.db.execute({ sql, args });
    const row = result.rows[0];
    return row && session.parse(row);
  }

  find(user: string) {
    return this.one("SELECT * FROM welcome_sessions WHERE bot=? AND member=?", this.bot, user);
  }

  async join(user: string, joined: number) {
    await this.db.execute({
      sql: "INSERT OR IGNORE INTO welcome_sessions(id,bot,member,joined,activity) VALUES(?,?,?,?,?)",
      args: [crypto.randomUUID(), this.bot, user, joined, joined],
    });
  }

  claim(user: string, joined: number, now: number) {
    return this.one(
      `UPDATE welcome_sessions SET phase='sending',activity=CASE WHEN phase='waiting' THEN ? ELSE activity END
      WHERE bot=? AND member=? AND joined=? AND joined>? AND (phase='waiting' OR (phase='failed' AND activity>?)) RETURNING *`,
      now,
      this.bot,
      user,
      joined,
      now - week,
      now - 90_000,
    );
  }

  settle(id: string, outcome: "active" | "blocked" | "failed", now: number) {
    return this.one(
      `UPDATE welcome_sessions SET phase=?,sent=CASE WHEN ?='active' THEN ? END
      WHERE id=? AND phase='sending' RETURNING *`,
      outcome,
      outcome,
      now,
      id,
    );
  }

  async stop(user: string) {
    const args = [this.bot, user];
    await this.db.batch(
      [
        { sql: "UPDATE welcome_sessions SET phase='stopped' WHERE bot=? AND member=?", args },
        {
          sql: "DELETE FROM welcome_turns WHERE session IN (SELECT id FROM welcome_sessions WHERE bot=? AND member=?)",
          args,
        },
      ],
      "write",
    );
  }

  async prune(now: number) {
    await this.db.batch(
      [
        {
          sql: "DELETE FROM welcome_turns WHERE at<? AND session IN (SELECT id FROM welcome_sessions WHERE bot=?)",
          args: [now - 90 * day, this.bot],
        },
        {
          sql: "UPDATE welcome_sessions SET member=NULL WHERE member IS NOT NULL AND joined<=? AND bot=?",
          args: [now - 2 * week, this.bot],
        },
      ],
      "write",
    );
  }

  async recent(id: string) {
    const result = await this.db.execute({
      sql: "SELECT input,output FROM welcome_turns WHERE session=? ORDER BY at DESC LIMIT 6",
      args: [id],
    });
    return result.rows.reverse().map(({ input, output }) => ({ input, output }));
  }

  /** Retry the same receipt only. The Discord delivery and email submission are separate effects. */
  async record(state: Session, event: string, input: string, output: string, now: number) {
    const statements = [
      {
        sql: `INSERT OR IGNORE INTO welcome_turns(event,session,at,input,output)
      SELECT ?,id,?,?,? FROM welcome_sessions WHERE id=? AND phase='active'`,
        args: [event, now, input, output, state.id],
      },
    ];
    if (!state.project && !state.intro && state.email_offer === state.revision) {
      statements.push({
        sql: "UPDATE welcome_sessions SET project=COALESCE(project,?) WHERE id=? AND phase='active'",
        args: [now, state.id],
      });
    }
    const result = await Result.tryPromise(() => this.db.batch(statements, "write"), {
      retry: {
        times: 2,
        delayMs: (_, ctx) => (ctx.attempt === 1 ? 250 : 1000),
        shouldRetry: ({ cause }) => {
          const status = httpStatusOf(cause);
          if (status) return status === 429 || status >= 500;
          return (
            z
              .object({
                code: z.enum([
                  "HRANA_WEBSOCKET_ERROR",
                  "SERVER_ERROR",
                  "ECONNRESET",
                  "ETIMEDOUT",
                  "NETWORK_ERROR",
                  "HTTP_GATEWAY_ERROR",
                ]),
              })
              .safeParse(cause).success || cause instanceof TypeError
          );
        },
      },
    });
    if (Result.isError(result)) console.warn("Welcome receipt unavailable");
  }

  async allowChat(id: string, now: number) {
    const result = await this.db.execute({
      sql: `UPDATE welcome_sessions SET chats=chats+1
      WHERE id=? AND phase='active' AND joined>? AND chats<30`,
      args: [id, now - week],
    });
    return result.rowsAffected === 1;
  }

  async allowEmail(id: string, offer: number, now: number) {
    const result = await this.db.execute({
      sql: `UPDATE welcome_sessions SET email_attempts=email_attempts+1,email_attempted=?
      WHERE id=? AND email_offer=? AND email_requested IS NULL AND email_attempts<3
      AND (email_attempted IS NULL OR email_attempted<=?) AND phase='active' AND joined>?`,
      args: [now, id, offer, now - 60_000, now - week],
    });
    return result.rowsAffected === 1;
  }

  /** Public activity never replaces the member's pending email offer. */
  advance(before: Session, profile: Profile, action: string, now: number) {
    const project = Number(!!profile.goal && profile.topics.length > 0);
    return this.one(
      `UPDATE welcome_sessions SET activity=?,revision=revision+1,goal=?,topics=?,
      email_offer=CASE WHEN project IS NULL AND ? THEN revision+1 ELSE email_offer END,
      email_requested=CASE WHEN ?='requested' THEN ? ELSE email_requested END,
      skipped=CASE WHEN ?='skip' THEN ? ELSE skipped END
      WHERE id=? AND revision=? AND phase='active' AND joined>? RETURNING *`,
      now,
      profile.goal,
      JSON.stringify(profile.topics),
      project,
      action,
      now,
      action,
      now,
      before.id,
      before.revision,
      now - week,
    );
  }

  async due(now: number) {
    const result = await this.db.execute({
      sql: `SELECT * FROM welcome_sessions WHERE bot=? AND phase='active'
      AND project IS NOT NULL AND reminded IS NULL AND posted IS NULL AND activity<=? AND joined>?
      ORDER BY activity LIMIT 25`,
      args: [this.bot, now - day, now - week],
    });
    return result.rows.map((item) => session.parse(item));
  }

  remind(id: string, now: number) {
    return this.one(
      `UPDATE welcome_sessions SET reminded=? WHERE id=? AND phase='active' AND joined>?
      AND project IS NOT NULL AND reminded IS NULL AND posted IS NULL AND activity<=? RETURNING *`,
      now,
      id,
      now - week,
      now - day,
    );
  }
}
