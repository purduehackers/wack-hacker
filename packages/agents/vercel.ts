import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { withEve } from "eve/vercel";

// Vercel compiles this file into a temporary directory before running the service build.
const agentRoot = dirname(fileURLToPath(import.meta.resolve("@wack/agent/package.json")));
const project = await withEve(
  {
    daemons: {
      bot: {
        root: "../..",
        entrypoint: "apps/bot/Dockerfile",
        instances: { iad1: 1 },
        resources: { requests: { memory: "1Gi" } },
        terminationGracePeriodSeconds: 30,
        livenessProbe: { httpGet: { port: 8081, path: "/live" }, initialDelaySeconds: 20 },
      },
      gateway: {
        root: "../..",
        entrypoint: "apps/agent/gateway/Dockerfile",
        instances: { iad1: 1 },
        resources: { requests: { memory: "1Gi" } },
        terminationGracePeriodSeconds: 30,
        livenessProbe: { httpGet: { port: 8080, path: "/live" }, initialDelaySeconds: 20 },
        bindings: [{ type: "service", service: "eve", format: "url", env: "EVE_SERVICE_URL" }],
      },
    },
  },
  { root: agentRoot },
);
const vercel = {
  ...project,
  services: {
    eve: {
      ...project.services.eve,
      root: ".",
      installCommand: "cd ../.. && bun install --frozen-lockfile",
      buildCommand:
        "cd ../../apps/agent && bun run eve build && mkdir -p ../../packages/agents/.vercel && mv .vercel/output ../../packages/agents/.vercel/",
      devCommand: "cd ../../apps/agent && bun run dev:eve",
    },
  },
};
export const config = vercel;
export default vercel;
