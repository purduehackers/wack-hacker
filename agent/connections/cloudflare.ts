import { defineDynamic } from "eve/connections";

import { connection } from "../lib/providers/connection.ts";

export default defineDynamic((ctx) =>
  connection(ctx, "cloudflare", {
    url: "https://mcp.cloudflare.com/mcp",
    description:
      "Purdue Hackers DNS and email. Use execute with one expression async () => cloudflare.request({...}) using strict JSON for all arguments.",
    token: process.env.CLOUDFLARE_API_TOKEN,
  }),
);
