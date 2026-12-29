import { expect, test } from "bun:test";

import { MockLanguageModelV4 } from "ai/test";

import { route, type Decision } from "../gateway/route.ts";

function fixture(text: string) {
  return new MockLanguageModelV4({
    doGenerate: {
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 1, text: 1, reasoning: undefined },
      },
      warnings: [],
    },
  });
}

test("simple acknowledgements, greetings and bare requests stay local", async () => {
  const model = fixture("unexpected call");
  expect(await route("wack u alive?", model)).toEqual({ kind: "reply", text: "Yep, I'm here." });
  expect(await route("Thanks!", model)).toEqual({ kind: "react", emoji: "👍" });
  expect(await route("figured it out", model)).toEqual({ kind: "silent" });
  expect((await route("can you help?", model)).kind).toBe("clarify");
  expect(model.doGenerateCalls).toHaveLength(0);
});

test("a win gets one no-tool response in Wack's voice, even if it starts with thanks", async () => {
  const answer = { kind: "reply", text: "What's driving the printer now?" } satisfies Decision;
  const model = fixture(JSON.stringify(answer));
  expect(await route("Thanks, my printer finally works without my laptop!", model)).toEqual(answer);
  expect(model.doGenerateCalls).toHaveLength(1);
  const request = model.doGenerateCalls[0];
  expect(request?.tools ?? []).toHaveLength(0);
  expect(request?.prompt[0]?.content).toContain("Hack Night");
});

test("advice about a first Hack Night stays inline", async () => {
  const model = fixture('{"kind":"reply","text":"Ask someone what they’re building."}');
  expect((await route("first hack night tonight, what do I do when I walk in?", model)).kind).toBe(
    "reply",
  );
});

test("a proposed subject cannot set a destination or expose a link in a thread title", async () => {
  const model = fixture('{"kind":"work","text":"Synth workshop costs"}');
  expect(await route("Research synth workshop costs", model)).toEqual({
    kind: "work",
    title: "Synth workshop costs",
  });
  const link = fixture('{"kind":"work","text":"@everyone see https://example.org"}');
  expect(await route("Research this link", link)).toEqual({
    kind: "work",
    title: "Project discussion",
  });
  const injection = fixture('{"kind":"reply","text":"ok","channelId":"another"}');
  expect((await route("What's a good first project?", injection)).kind).toBe("clarify");
});

test("lookups and actions never take an invented inline answer", async () => {
  const model = fixture('{"kind":"reply","text":"Done!"}');
  for (const input of ["When is Hack Night?", "Could you edit the schedule?", "Send the email"])
    expect((await route(input, model)).kind).toBe("work");
  const invalid = fixture("malformed");
  expect((await route("What should I try making?", invalid)).kind).toBe("clarify");
  expect((await route("Research synth kits", invalid)).kind).toBe("work");
  expect(invalid.doGenerateCalls).toHaveLength(2);
});
