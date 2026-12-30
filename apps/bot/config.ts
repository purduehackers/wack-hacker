/** @fileoverview Every deterministic workflow uses this Discord application's own client and lease. */

import type { RedisClient } from "@wack/io/redis.ts";
import type { Client } from "discord.js";

import type { Settings } from "./settings.ts";
import type { Reporter } from "./utils/result/observe.ts";

export interface BotContext {
  readonly client: Client<true>;
  readonly config: Settings;
  readonly redis: RedisClient;
  readonly reporter: Reporter;
  readonly renew: () => Promise<boolean>;
}
