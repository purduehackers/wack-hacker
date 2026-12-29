import { defineDynamic } from "eve/connections";

import { connection } from "../lib/providers/connection.ts";

export default defineDynamic((ctx) =>
  connection(ctx, "linear", {
    url: "https://mcp.linear.app/mcp",
    description: "Linear issues, projects and team activity.",
    token: process.env.LINEAR_API_KEY,
  }),
);
