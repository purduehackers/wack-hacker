import * as Sentry from "@sentry/bun";
import { z } from "zod";

// Start Sentry before env.ts validates credentials so it can report configuration errors.
const sampleRate = z
  .string()
  .regex(z.regexes.number)
  .transform((value) => Number.parseFloat(value))
  .pipe(z.number().min(0).max(1));

Sentry.init({
  dsn: process.env["SENTRY_DSN"],
  enabled: process.env["SENTRY_DSN"] !== undefined,
  environment: process.env["VERCEL_ENV"] ?? process.env["NODE_ENV"] ?? "development",
  release: process.env["SENTRY_RELEASE"],
  // Bot deliveries read the active W3C parent through the OpenTelemetry API.
  enableOpenTelemetrySetup: true,
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    graphQL: { document: false, variables: false },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
    frameContextLines: 5,
  } satisfies Sentry.ExhaustiveDataCollection,
  integrations: [
    Sentry.consoleLoggingIntegration({ levels: ["info", "warn", "error"] }),
    // Meta requires an access_token query parameter for token refresh.
    Sentry.fetchIntegration({
      shouldCreateSpanForRequest: (url) =>
        !url.startsWith("https://graph.instagram.com/refresh_access_token"),
    }),
  ],
  tracesSampleRate: sampleRate.safeParse(process.env["SENTRY_TRACES_SAMPLE_RATE"]).data ?? 0.1,
});
