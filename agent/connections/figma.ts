import { defineDynamic } from "eve/connections";

import { connection } from "../lib/providers/connection.ts";

export default defineDynamic((ctx) =>
  connection(ctx, "figma", {
    url: "https://mcp.figma.com/mcp",
    description: "Read Figma file context, designs, variables and screenshots.",
    token: process.env.FIGMA_MCP_TOKEN,
  }),
);
