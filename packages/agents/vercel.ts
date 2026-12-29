import project from "../../vercel.ts";

// The shared Vercel project builds from packages/agents while main uses the monorepo.
const root = "../..";
const vercel = {
  ...project,
  installCommand: "cd ../.. && bun install --frozen-lockfile",
  daemons: {
    community: { ...project.daemons.community, root },
    gateway: { ...project.daemons.gateway, root },
  },
  services: {
    eve: {
      ...project.services.eve,
      root: ".",
      buildCommand:
        "cd ../.. && bun run build && mkdir -p packages/agents/.vercel && mv .vercel/output packages/agents/.vercel/",
      devCommand: "cd ../.. && bun run dev",
    },
  },
};

export const config = vercel;
export default vercel;
