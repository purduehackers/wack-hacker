/** The Vercel project root is packages/agents. Both images use the repository build context. */
import { resolve } from "node:path";

import { withEve } from "eve/vercel";

/** The gateway calls the Eve service from the same release. No public bot listener. */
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
  { root: resolve(import.meta.dir, "../../apps/agent") },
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
