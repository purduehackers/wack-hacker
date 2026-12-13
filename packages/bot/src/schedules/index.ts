/**
 * The schedule registry.
 *
 * Explicit, like the command and event registries. Dependencies are passed in
 * because jobs need the drop store and the CMS client, and a job
 * reaching for a module-level singleton would be untraceable at startup.
 */

import { isOptedOut } from "@repo/shared/privacy";
import type { RedisClient } from "@repo/shared/redis";

import type { Schedule } from "../framework/schedules.ts";
import { createCmsClient } from "../integrations/cms.ts";
import { commitSchedule } from "../integrations/commit-overflow.ts";
import { createImageDropStore } from "../integrations/image-drop.ts";
import type { InstagramConfig } from "../integrations/socials/credentials.ts";
import { hackNightCleanup } from "./hack-night-cleanup.ts";
import { hackNightCountdown } from "./hack-night-countdown.ts";
import { hackNightPhotographyThread } from "./hack-night-photography-thread.ts";
import { socialsSchedules } from "./socials.ts";
import { websiteEventSync } from "./website-event-sync.ts";

export interface ScheduleDeps {
  readonly commitSecret?: string | undefined;
  readonly redis: RedisClient;
  readonly cmsApiKey: string;
  readonly socials: InstagramConfig;
}

export function buildSchedules(deps: ScheduleDeps): readonly Schedule[] {
  const drops = createImageDropStore(deps.redis);
  const cms = createCmsClient({ apiKey: deps.cmsApiKey });

  return [
    ...(deps.commitSecret
      ? [
          commitSchedule({
            secret: deps.commitSecret,
            optedOut: (id: string) => isOptedOut(deps.redis, id),
          }),
        ]
      : []),
    websiteEventSync({ cms }),
    hackNightCountdown(),
    hackNightPhotographyThread({ drops }),
    hackNightCleanup({ drops, cms }),
    ...socialsSchedules(deps.redis, deps.socials),
  ];
}
