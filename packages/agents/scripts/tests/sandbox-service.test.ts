/** @fileoverview Check the production provider and both Eve workflows across independent workers. */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { startLibsqlFixture } from "./libsql-http.ts";

test("workflow calls survive a cold restart and preserve one receipt per effect", async () => {
  const db = await startLibsqlFixture();
  try {
    await db.client.executeMultiple(
      await Bun.file(
        join(import.meta.dir, "../../../shared/migrations/0002_workspace_receipts.sql"),
      ).text(),
    );
    for (const mode of ["start", "reopen"]) {
      const child = Bun.spawn(
        [process.execPath, "--no-env-file", join(import.meta.dir, "sandbox-service.ts"), mode],
        {
          env: {
            AGENT_INGRESS_SECRET: "agent-fixture",
            BOT_INGRESS_SECRET: "bot-fixture",
            BOT_URL: "https://bot.invalid",
            REDIS_URL: "redis://127.0.0.1:1",
            TURSO_DATABASE_URL: db.url,
            TURSO_AUTH_TOKEN: db.authToken,
          },
          stdout: "ignore",
          stderr: "pipe",
          timeout: 15_000,
        },
      );
      const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(code, error).toBe(0);
      const record = await db.client.execute(
        "SELECT revision,receipt_count,terminal FROM agent_workspaces",
      );
      expect(record.rows).toHaveLength(1);
      expect(record.rows[0]).toMatchObject(
        mode === "start"
          ? { revision: 2, receipt_count: 2, terminal: 0 }
          : { revision: 3, receipt_count: 0, terminal: 1 },
      );
      const receipts = await db.client.execute(
        "SELECT operation_key FROM agent_workspace_operations",
      );
      expect(receipts.rows).toHaveLength(mode === "start" ? 2 : 0);
    }
  } finally {
    await db.stop();
  }
}, 35_000);
