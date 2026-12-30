import { bufferUrl } from "@wack/buffer/client.ts";
import { defineDynamic } from "eve/connections";

import { connection } from "../lib/providers/connection.ts";

export default defineDynamic((ctx) =>
  connection(ctx, "buffer", {
    url: bufferUrl,
    description: "Buffer channels, media, posts, ideas and templates.",
    token: process.env.BUFFER_API_KEY,
  }),
);
