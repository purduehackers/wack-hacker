import { DISCORD_IDS } from "@repo/shared/discord";
import type { RedisClient } from "@repo/shared/redis";
import { Result } from "better-result";

import type { Schedule } from "../framework/schedules.ts";
import { createInstagramCredentials } from "../integrations/socials/credentials.ts";
import type { InstagramConfig } from "../integrations/socials/credentials.ts";
import {
  createSocialDelivery,
  deliverSocialPosts,
  verifySocialsAccess,
} from "../integrations/socials/deliver.ts";
import { createSocialSources } from "../integrations/socials/index.ts";
import { pollSocialSource } from "../integrations/socials/poll.ts";
import { createSocialStore, SOCIALS_NAMESPACE } from "../integrations/socials/store.ts";

/** Schedule delivery separately so the queue drains during source outages. */
export function socialsSchedules(redis: RedisClient, config: InstagramConfig): readonly Schedule[] {
  const credentials = createInstagramCredentials({
    redis,
    namespace: SOCIALS_NAMESPACE,
    accountId: config.accountId,
    bootstrapToken: config.token,
  });
  const adapters = createSocialSources({ accountId: config.accountId, token: credentials.current });
  const store = createSocialStore(redis, SOCIALS_NAMESPACE);
  return [
    ...adapters.flatMap((source): Schedule[] => [
      {
        name: `socials-poll-${source.id}`,
        cron: "*/5 * * * *",
        run: () => store.run(source, (lease) => pollSocialSource(source, lease)),
      },
      {
        name: `socials-deliver-${source.id}`,
        cron: "* * * * *",
        run: ({ client }) =>
          store.run(source, (lease) => {
            const channel = DISCORD_IDS.channels.SOCIALS;
            const delivery = createSocialDelivery(client, channel, async () => {
              const access = await verifySocialsAccess(client, channel);
              if (Result.isError(access)) return access;
              return lease.renew();
            });
            return deliverSocialPosts(source, lease, delivery);
          }),
      },
    ]),
    {
      name: "socials-instagram-refresh",
      cron: "15 9 * * *",
      run: credentials.refresh,
    },
  ];
}
