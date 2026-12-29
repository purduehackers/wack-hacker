import { defineAgent } from "eve";

export default defineAgent({
  defaultTools: false,
  build: { externalDependencies: ["just-bash"] },
  limits: { sessionTimeoutMs: 2 * 60 * 60_000 },
  model: "meta/muse-ember-1.1",
});
