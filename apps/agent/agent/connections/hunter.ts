import { defineDynamic } from "eve/connections";

import { connection } from "../lib/providers/connection.ts";

export default defineDynamic((ctx) =>
  connection(ctx, "hunter", {
    url: "https://mcp.hunter.io/mcp",
    description: "Research organizations and find or verify professional email addresses.",
    headers: { "X-API-Key": process.env.HUNTER_API_KEY ?? "" },
  }),
);
