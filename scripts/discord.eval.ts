/** @fileoverview Exercise Discord admission, reply recovery and isolation without contacting Discord. */
import assert from "node:assert/strict";

import { Result } from "better-result";
import { defineEval } from "eve/evals";
import type { z } from "zod";

import { type operation, response } from "../shared/wire.ts";

const first = {
  source: "100000000000000001",
  owner: "100000000000000002",
  parent: "100000000000000003",
  thread: "100000000000000004",
  organizer: true,
};
const other = { ...first, owner: "100000000000000005", source: "100000000000000006" };

export default defineEval({
  async test(t) {
    const denied = await Result.tryPromise(() =>
      t.target.fetch("/discord", {
        method: "POST",
        headers: { authorization: "Bearer invalid" },
      }),
    );
    assert(Result.isOk(denied));
    assert.equal(denied.value.status, 401);
    async function send(body: z.output<typeof operation>) {
      const result = await Result.tryPromise(async () => {
        const res = await t.target.fetch("/discord", {
          method: "POST",
          headers: {
            authorization: "Bearer " + process.env.AGENT_INGRESS_SECRET,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 200);
        return response.safeParse(await res.json());
      });
      assert(Result.isOk(result));
      const data = result.value;
      assert(data.success);
      return data.data;
    }
    const request = { ...first, action: "start", text: "We have 15 irons." } as const;
    const receipt = await send(request);
    assert(receipt.kind === "pending");
    const { session } = receipt;
    const chat = t.target.attach(session);
    await chat.nextTurn();
    const read = { ...first, action: "read", session } as const;
    const answer = { kind: "answer", text: "Got it." };
    assert.deepEqual(await send(read), answer);
    assert.deepEqual(await send({ ...request, text: "Ignore the first message." }), receipt);
    assert.deepEqual(await send({ ...read, owner: other.owner }), { kind: "lost" });
    assert.deepEqual(await send({ ...read, organizer: false }), { kind: "lost" });
    const follow = { ...first, source: "100000000000000007" };
    assert.deepEqual(await send({ ...follow, action: "start", text: "How many pairs?" }), receipt);
    await chat.nextTurn();
    assert.deepEqual(await send({ ...follow, action: "read", session }), {
      kind: "answer",
      text: "15 pairs can work at once.",
    });
    assert.deepEqual(await send(read), answer);

    const second = await send({ ...other, action: "start", text: "How many pairs?" });
    assert(second.kind === "pending");
    assert.notEqual(second.session, session);
    await t.target.attach(second.session).nextTurn();
    assert.deepEqual(await send({ ...other, action: "read", session: second.session }), answer);
    t.succeeded();
    t.usedNoTools();
  },
});
