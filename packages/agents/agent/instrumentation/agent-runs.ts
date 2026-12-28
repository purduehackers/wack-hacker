import { agentRuns } from "eve/instrumentation/otel";

export default agentRuns({
  exportPolicy: {
    /** Keep private prompts and completions out of the default Vercel export. */
    span: ({ audience }) =>
      audience === "public" ? { emit: true } : { redact: true, inputs: true, outputs: true },
  },
});
