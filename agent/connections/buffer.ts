import { defineDynamic } from "eve/connections";

import { bufferUrl } from "../lib/providers/buffer/client.ts";
import { connection } from "../lib/providers/connection.ts";

export default defineDynamic((ctx) =>
  connection(ctx, "buffer", {
    url: bufferUrl,
    description: "Buffer channels, media, posts, ideas and templates.",
    token: process.env.BUFFER_API_KEY,
  }),
);
