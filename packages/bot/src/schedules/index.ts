/** @fileoverview Register scheduled jobs and share their clients across runs. */

import { readSaveGrant } from "@repo/shared/commit-overflow";
import { isOptedOut } from "@repo/shared/privacy";
import type { RedisClient } from "@repo/shared/redis";

import { badgeIntegration, badgeSchedule, type BadgeSettings } from "../badges/delivery.ts";
import type { Schedule } from "../framework/schedules.ts";
import { createCmsClient } from "../integrations/cms.ts";
import { reminderSchedule } from "../integrations/commit-overflow-reminders.ts";
import { commitSchedule } from "../integrations/commit-overflow.ts";
import { createImageDropStore } from "../integrations/image-drop.ts";
import type { InstagramConfig } from "../integrations/socials/credentials.ts";
import { hackNightCleanup } from "./hack-night-cleanup.ts";
import { hackNightCountdown } from "./hack-night-countdown.ts";
import { hackNightPhotographyThread } from "./hack-night-photography-thread.ts";
import { socialsSchedules } from "./socials.ts";
import { websiteEventSync } from "./website-event-sync.ts";

export interface ScheduleDeps extends BadgeSettings {
  readonly commitSecret?: string | undefined;
  readonly redis: RedisClient;
  readonly cmsApiKey: string;
  readonly socials: InstagramConfig;
}

/** Register Commit Overflow jobs only when the bot has a signing secret. */
export function buildSchedules(deps: ScheduleDeps): readonly Schedule[] {
  const badges = badgeIntegration(deps);
  const drops = createImageDropStore(deps.redis);
  const cms = createCmsClient({ apiKey: deps.cmsApiKey });

  return [
    ...(badges.enabled ? [badgeSchedule(badges)] : []),
    ...(deps.commitSecret
      ? [
          commitSchedule({
            secret: deps.commitSecret,
            optedOut: (id: string) => isOptedOut(deps.redis, id),
          }),
          reminderSchedule(
            {
              secret: deps.commitSecret,
              optedOut: (id: string) => isOptedOut(deps.redis, id),
              grant: (message: string) => readSaveGrant(deps.redis, message),
            },
            deps.redis,
          ),
        ]
      : []),
    websiteEventSync({ cms }),
    hackNightCountdown(),
    hackNightPhotographyThread({ drops }),
    hackNightCleanup({ drops, cms }),
    ...socialsSchedules(deps.redis, deps.socials),
  ];
}
