import { defineDynamic } from "eve/connections";

import { connection } from "../lib/providers/connection.ts";

export default defineDynamic((ctx) =>
  connection(ctx, "resend", {
    url: "https://mcp.resend.com/mcp",
    description:
      "Resend email, broadcasts, contacts and domains. Include the subject and full message for review before sending.",
    token: process.env.RESEND_API_KEY,
  }),
);
