import { LinearClient } from "@linear/sdk";

import { env } from "../env.ts";
const linearApiKey = env.LINEAR_API_KEY ?? "missing-linear-api-key";
export const linear = new LinearClient({ apiKey: linearApiKey });
