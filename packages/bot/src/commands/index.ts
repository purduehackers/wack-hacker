/** Keep the bot's command list in sync with scripts/register-commands.ts. */

import type { UpstreamError } from "@repo/shared/errors";
import type { RedisClient } from "@repo/shared/redis";
import { Result } from "@repo/shared/result";
import type { Reporter } from "@repo/shared/result/observe";

import { badgeIntegration, type BadgeSettings } from "../badges/delivery.ts";
import type { SlashCommand } from "../framework/commands.ts";
import { createCmsClient } from "../integrations/cms.ts";
import { createDashboardWriter } from "../integrations/dashboard.ts";
import { createEventDirectory } from "../integrations/event-directory.ts";
import { createImageDropStore } from "../integrations/image-drop.ts";
import { createPhackLinkWriter } from "../integrations/phack-links.ts";
import { badgeCommand } from "./badge.ts";
import { commitCommand } from "./commit-overflow.ts";
import { hackNightCommand } from "./hack-night.ts";
import { imageDropCommand } from "./image-drop.ts";
import { phackCommand } from "./phack.ts";
import { ping } from "./ping.ts";
import { privacyCommand } from "./privacy.ts";

export interface CommandDeps extends BadgeSettings {
  readonly commitSecret?: string | undefined;
  readonly redis: RedisClient;
  readonly vercelToken: string;
  readonly phackToken: string;
  readonly phackUrl: string;
  readonly dashboardGlobalConfig: string;
  readonly cmsApiKey: string;
  readonly reporter: Reporter;
}

/**
 * Build commands at startup so a malformed dashboard connection string stops the bot
 * before an organizer needs /hack-night.
 */
export function buildCommands(deps: CommandDeps): Result<readonly SlashCommand[], UpstreamError> {
  const dashboard = createDashboardWriter({
    vercelToken: deps.vercelToken,
    connectionString: deps.dashboardGlobalConfig,
  });
  if (Result.isError(dashboard)) return dashboard;

  const cms = createCmsClient({ apiKey: deps.cmsApiKey });
  const badges = badgeIntegration(deps);
  const drops = createImageDropStore(deps.redis);
  // Both event pickers share a cache to avoid duplicate CMS requests.
  const directory = createEventDirectory({ cms, redis: deps.redis, reporter: deps.reporter });

  return Result.ok([
    ping,
    ...(badges.enabled ? [badgeCommand(badges)] : []),
    ...(deps.commitSecret ? [commitCommand(deps.redis, deps.commitSecret)] : []),
    privacyCommand(deps.redis),
    hackNightCommand({ dashboard: dashboard.value, cms, drops, directory }),
    imageDropCommand({ cms, drops, directory }),
    phackCommand(createPhackLinkWriter(deps.phackToken, deps.phackUrl)),
  ]);
}
