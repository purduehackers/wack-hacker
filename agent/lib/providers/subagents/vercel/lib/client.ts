import { Vercel } from "@vercel/sdk";
import { panic } from "better-result";

import { env } from "../../../env.ts";

let client: Vercel | undefined;

/** The domain runtime checks the token before any SDK or stream request. */
export function apiToken(): string {
  return env.VERCEL_API_TOKEN ?? panic("Vercel tool bypassed its token check");
}

/** Create the shared client on first use so offline discovery needs no credentials. */
export function vercel(): Vercel {
  client ??= new Vercel({ bearerToken: apiToken() });
  return client;
}
