import { defineDynamic } from "eve/connections";

import { connection } from "../lib/providers/connection.ts";

export default defineDynamic((ctx) =>
  connection(ctx, "vercel", {
    url: "https://mcp.vercel.com",
    description:
      "Purdue Hackers Vercel projects, deployments, logs and domains. Use teamId team_kOQWJUQYzGW4blWthdK71Y8A.",
    token: process.env.VERCEL_API_TOKEN,
  }),
);
