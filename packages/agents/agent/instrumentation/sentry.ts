import * as Sentry from "@sentry/node";
import { defineInstrumentation } from "eve/instrumentation";
import { z } from "zod";

const sampleRate = z
  .string()
  .regex(z.regexes.number)
  .transform((value) => Number.parseFloat(value))
  .pipe(z.number().min(0).max(1));

export default defineInstrumentation({
  setup: ({ agentName }) => {
    process.env["OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT"] ??= "65536";
    Sentry.init({
      dsn: process.env["SENTRY_DSN"],
      enabled: process.env["SENTRY_DSN"] !== undefined,
      environment: process.env["VERCEL_ENV"] ?? process.env["NODE_ENV"] ?? "development",
      release: process.env["SENTRY_RELEASE"],
      serverName: agentName,
      dataCollection: {
        userInfo: true,
        cookies: false,
        httpHeaders: false,
        httpBodies: [],
        urlQueryParams: false,
        graphQL: { document: false, variables: false },
        genAI: { inputs: true, outputs: true },
        mcp: { inputs: false, outputs: false },
        databaseQueryData: false,
        queues: false,
        stackFrameVariables: false,
        frameContextLines: 5,
      } satisfies Sentry.ExhaustiveDataCollection,
      integrations: [
        Sentry.eveIntegration(),
        Sentry.consoleLoggingIntegration({ levels: ["info", "warn", "error"] }),
      ],
      tracesSampleRate: sampleRate.safeParse(process.env["SENTRY_TRACES_SAMPLE_RATE"]).data ?? 0.1,
    });
  },
  events: {
    "turn.started": ({ sessionId }) => Sentry.setConversationId(sessionId),
    /** A durable turn can resume in a fresh request with its own isolation scope. */
    "model.started": ({ scope }) => Sentry.setConversationId(scope.sessionId),
  },
  async flush() {
    await Sentry.flush(2_000);
  },
  async shutdown() {
    await Sentry.close(2_000);
  },
});
