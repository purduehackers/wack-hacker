import { defineDynamic } from "eve/connections";

import { connection } from "../lib/providers/connection.ts";

export default defineDynamic((ctx) =>
  connection(ctx, "serpapi", {
    url: "https://mcp.serpapi.com/mcp",
    description: "Find products for the shopping cart using params.engine amazon.",
    token: process.env.SERPAPI_API_KEY,
  }),
);
