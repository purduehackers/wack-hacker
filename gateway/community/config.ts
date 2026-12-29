/** @fileoverview Every deterministic workflow shares the gateway client and lease. */
import type { Client } from "discord.js";

import type { Settings } from "../settings.ts";
import type { RedisClient } from "./core/redis/client.ts";
import type { Reporter } from "./core/result/observe.ts";

export interface CommunityContext {
  readonly client: Client<true>;
  readonly config: Settings;
  readonly redis: RedisClient;
  readonly reporter: Reporter;
  readonly renew: () => Promise<boolean>;
}
