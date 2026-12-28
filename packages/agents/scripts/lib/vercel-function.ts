/** @fileoverview Run beside the emitted Vercel handler under Node, outside the repository. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Result } from "better-result";

const checked = await Result.tryPromise(async () => {
  assert.match(process.version, /^v24\./u);
  const [probe, ...other] = process.argv.slice(2);
  assert.ok(probe);
  const handler = (await import(pathToFileURL(join(process.cwd(), "index.mjs")).href)).default;
  async function post(path: string, token?: string): Promise<Response> {
    const headers = new Headers({ "content-type": "application/json" });
    if (token) headers.set("authorization", "Bearer " + token);
    const reply = await Result.tryPromise(async (): Promise<Response> =>
      handler.fetch(
        new Request("http://127.0.0.1" + path, {
          method: "POST",
          headers,
          body: JSON.stringify({ continuationKey: "991212121212121212" }),
        }),
      ),
    );
    assert.ok(Result.isOk(reply), "Handler rejected " + path);
    return reply.value;
  }
  for (const path of [probe, ...other]) {
    assert.equal((await post(path)).status, 401, path);
    assert.equal((await post(path, "incorrect")).status, 401, path);
  }
  const response = await post(probe, process.env["AGENT_INGRESS_SECRET"]);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    protocol: "session-affinity-v1",
    identity: {
      id: "dpl_local",
      projectId: "prj_local",
      runtime: "eve-1.29.0",
      sandbox: "durable-bash-v2",
    },
  });
});
if (Result.isError(checked)) console.error(checked.error.cause);
// The deployed function keeps a pooled Redis connection open for later requests.
process.exit(Number(Result.isError(checked)));
