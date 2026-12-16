/** Shared by the root agent and every specialist. */
export const AGENT_MODEL = {
  model: "meta/muse-ember-1.1",
  modelOptions: {
    providerOptions: {
      gateway: { caching: "auto" },
    },
  },
} as const;
