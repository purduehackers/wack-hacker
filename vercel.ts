import { withEve } from "eve/vercel";

/** The gateway calls the Eve service from the same release. No public bot listener. */
const vercel = await withEve({
  daemons: {
    community: {
      root: ".",
      entrypoint: "community/Dockerfile",
      instances: { iad1: 1 },
      resources: { requests: { memory: "1Gi" } },
      terminationGracePeriodSeconds: 30,
      livenessProbe: { httpGet: { port: 8081, path: "/live" }, initialDelaySeconds: 20 },
    },
    gateway: {
      root: ".",
      entrypoint: "gateway/Dockerfile",
      instances: { iad1: 1 },
      resources: { requests: { memory: "1Gi" } },
      terminationGracePeriodSeconds: 30,
      livenessProbe: { httpGet: { port: 8080, path: "/live" }, initialDelaySeconds: 20 },
      bindings: [{ type: "service", service: "eve", format: "url", env: "EVE_SERVICE_URL" }],
    },
  },
});
export const config = vercel;
export default vercel;
