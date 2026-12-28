import { otel } from "eve/instrumentation/otel";

export default otel({
  traceChannelRequests: true,
  /** Sentry needs both sides of each exchange to reconstruct this guild's conversations. */
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
});
