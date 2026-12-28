import { panic } from "better-result";
import Cloudflare from "cloudflare";

import { env } from "../../../env.ts";

let client: Cloudflare | undefined;

/** Delay construction until the domain runtime checks the credentials. */
export function cloudflare(): Cloudflare {
  client ??= new Cloudflare({
    apiToken: env.CLOUDFLARE_API_TOKEN ?? panic("Cloudflare tool bypassed its token check"),
  });
  return client;
}

/** Both Cloudflare and Outreach must check the account before running account-scoped tools. */
export function accountId(): string {
  return env.CLOUDFLARE_ACCOUNT_ID ?? panic("Cloudflare tool bypassed its account check");
}
