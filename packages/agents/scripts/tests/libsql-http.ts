/** @fileoverview Exercise the deployed HTTP client against a disposable local libSQL database. */
import assert from "node:assert/strict";

import { createClient, type Client, type ResultSet, type Value } from "@libsql/client";
import { wireNull } from "@repo/shared/json";
import { Result } from "better-result";
import { z } from "zod";

const argument = z.discriminatedUnion("type", [
  z.object({ type: z.literal("float"), value: z.number() }),
  z.object({ type: z.literal("integer"), value: z.string().pipe(z.coerce.bigint()) }),
  z.object({ type: z.literal("text"), value: z.string() }),
  z.object({ type: z.literal("null") }),
]);
const statement = z.object({
  sql: z.string().optional(),
  sql_id: z.int().optional(),
  args: z.array(argument),
  named_args: z.tuple([]),
});
const pipeline = z.object({
  requests: z.array(
    z.discriminatedUnion("type", [
      z.object({ type: z.literal("execute"), stmt: statement }),
      z.object({ type: z.literal("store_sql"), sql_id: z.int(), sql: z.string() }),
      z.object({
        type: z.literal("batch"),
        batch: z.object({ steps: z.array(z.object({ stmt: statement })) }),
      }),
      z.object({ type: z.literal("close") }),
    ]),
  ),
});

function cell(value: Value) {
  if (value === wireNull) return { type: "null" };
  if (z.string().safeParse(value).success) return { type: "text", value };
  if (z.number().safeParse(value).success && !Number.isInteger(value))
    return { type: "float", value };
  if (value instanceof ArrayBuffer)
    return { type: "blob", base64: Buffer.from(value).toString("base64") };
  return { type: "integer", value: String(value) };
}

function rows(result: ResultSet) {
  return {
    cols: result.columns.map((name, i) => ({ name, decltype: result.columnTypes[i] })),
    rows: result.rows.map((row) => Array.from(row, cell)),
    affected_row_count: result.rowsAffected,
    last_insert_rowid: result.lastInsertRowid?.toString(),
  };
}

/** Handle the Hrana v2 execute and write-batch forms emitted by @libsql/client/web. */
async function run(client: Client, input: z.output<typeof pipeline>) {
  const stored = new Map<number, string>();
  function resolve(stmt: z.output<typeof statement>) {
    const sql = stmt.sql ?? stored.get(stmt.sql_id ?? -1);
    assert(sql, "Missing SQL statement");
    return {
      sql,
      args: stmt.args.map((arg) => (arg.type === "null" ? wireNull : arg.value)),
    };
  }
  const results = [];
  for (const item of input.requests) {
    const { type } = item;
    if (type === "store_sql") stored.set(item.sql_id, item.sql);
    if (type === "execute") {
      const data = await client.execute(resolve(item.stmt));
      results.push({ type: "ok", response: { type, result: rows(data) } });
    } else if (type === "batch") {
      const steps = item.batch.steps.map(({ stmt }) => resolve(stmt));
      assert.equal(steps[0]?.sql, "BEGIN IMMEDIATE");
      assert.equal(steps.at(-2)?.sql, "COMMIT");
      assert.equal(steps.at(-1)?.sql, "ROLLBACK");
      const data = await client.batch(steps.slice(1, -2), "write");
      const empty = { cols: [], rows: [], affected_row_count: 0 };
      const batch = {
        step_results: [empty, ...data.map(rows), empty, wireNull],
        step_errors: steps.map(() => wireNull),
      };
      results.push({ type: "ok", response: { type, result: batch } });
    } else results.push({ type: "ok", response: { type } });
  }
  return { results };
}

/** The caller applies its migrations and closes the loopback server in a finally block. */
export async function startLibsqlFixture() {
  const client = createClient({ url: "file::memory:" });
  await client.execute("SELECT 1");
  const authToken = crypto.randomUUID();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (
        request.method !== "POST" ||
        URL.parse(request.url)?.pathname !== "/v2/pipeline" ||
        request.headers.get("authorization") !== "Bearer " + authToken
      )
        return new Response("Unauthorized local pipeline", { status: 403 });
      const body = await Result.tryPromise(async () => pipeline.parse(await request.json()));
      if (Result.isError(body)) return new Response("Unsupported local request", { status: 400 });
      return Response.json(await run(client, body.value));
    },
  });
  return {
    client,
    authToken,
    url: server.url.origin,
    async stop() {
      await server.stop(true);
      client.close();
    },
  };
}
