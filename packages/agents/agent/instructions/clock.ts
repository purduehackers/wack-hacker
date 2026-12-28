import { turn } from "eve/events";
import { defineDynamic, defineInstructions } from "eve/instructions";

export default defineDynamic((ctx) => {
  // Keep the reference time stable across the steps and replays of one request.
  const startedAt = ctx.turn && turn(ctx.view, ctx.turn.id)?.startedAt;
  return defineInstructions({
    content: [
      "# Now",
      "",
      `The current time is ${startedAt ?? ctx.now.toISOString()}.`,
      "",
      "Use this time for relative requests like “in five minutes”.",
      "Do not start a sandbox to read the clock.",
    ].join("\n"),
  });
});
