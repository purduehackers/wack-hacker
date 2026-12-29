import { Result } from "better-result";

import { DISCORD_IDS, wackHackerId } from "../../shared/core/discord/constants.ts";
import { Transient } from "../../shared/core/errors.ts";
import type { RedisClient } from "../../shared/core/redis/client.ts";
import type { Schedule } from "../framework/schedules.ts";
import {
  createInstagramCredentials,
  type InstagramConfig,
} from "../integrations/socials/credentials.ts";
import {
  createSocialDelivery,
  deliverSocialPosts,
  verifySocialsAccess,
  type SocialTarget,
} from "../integrations/socials/deliver.ts";
import { createSocialSources } from "../integrations/socials/index.ts";
import { pollSocialSource } from "../integrations/socials/poll.ts";
import { createSocialStore, SOCIALS_NAMESPACE } from "../integrations/socials/store.ts";

function lost() {
  return Result.err(
    new Transient({ operation: "socials", detail: "writer lease or destination changed" }),
  );
}

function botNamespace(target: SocialTarget) {
  return "{wack:" + target.botId + "}:" + SOCIALS_NAMESPACE;
}

/** Only Wack Hacker posting to its original public channel can resume the legacy feeds. */
export function feedNamespace(target: SocialTarget) {
  if (
    target.botId === wackHackerId &&
    target.channelId === DISCORD_IDS.channels.SOCIALS &&
    target.crosspost
  )
    return SOCIALS_NAMESPACE;
  return (
    botNamespace(target) +
    ":" +
    target.channelId +
    (target.crosspost ? ":announcement" : ":private")
  );
}

/** Schedule delivery separately so the queue drains during source outages. */
export function socialsSchedules(
  redis: RedisClient,
  target: SocialTarget,
  current: () => boolean,
  config?: InstagramConfig,
): Schedule[] {
  const credentials =
    config &&
    createInstagramCredentials({
      redis,
      namespace: feedNamespace(target),
      resumeExisting: feedNamespace(target) === SOCIALS_NAMESPACE,
      accountId: config.accountId,
      bootstrapToken: config.token,
      allowRefresh: config.allowRefresh,
    });
  const adapters = createSocialSources(
    config && credentials && { accountId: config.accountId, token: credentials.current },
  );
  const store = createSocialStore(redis, feedNamespace(target));
  const jobs = adapters.flatMap((source): Schedule[] => [
    {
      name: `socials-poll-${source.id}`,
      cron: "*/5 * * * *",
      run: async ({ renew }) =>
        current() && (await renew())
          ? store.run(source, (lease) => pollSocialSource(source, lease))
          : lost(),
    },
    {
      name: `socials-deliver-${source.id}`,
      cron: "* * * * *",
      run: ({ client, renew }) =>
        store.run(source, (lease) => {
          const delivery = createSocialDelivery(
            client,
            target.channelId,
            async () => {
              if (!current() || client.user.id !== target.botId) return lost();
              const access = await verifySocialsAccess(client, target);
              if (Result.isError(access)) return access;
              const held = await lease.renew();
              if (Result.isError(held)) return held;
              return (await renew()) && current() ? Result.ok() : lost();
            },
            target.crosspost,
            async () => current() && (await renew()),
          );
          return deliverSocialPosts(source, lease, delivery);
        }),
    },
  ]);
  if (config?.allowRefresh && credentials)
    jobs.push({
      name: "socials-instagram-refresh",
      cron: "15 9 * * *",
      run: async ({ renew }) =>
        current() && (await renew())
          ? credentials.refresh(async () => (await renew()) && current())
          : lost(),
    });
  return jobs;
}
