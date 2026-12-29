/** @fileoverview Every deterministic workflow uses this Discord application's own client and lease. */
import type { Client } from "discord.js";

import type { RedisClient } from "../shared/core/redis/client.ts";
import type { Reporter } from "./core/result/observe.ts";
import type { Settings } from "./settings.ts";

export interface CommunityContext {
  readonly client: Client<true>;
  readonly config: Settings;
  readonly redis: RedisClient;
  readonly reporter: Reporter;
  readonly renew: () => Promise<boolean>;
}
