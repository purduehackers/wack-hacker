import { pollBadges, type BadgeIntegration } from "@wack/badges/delivery.ts";

import type { Schedule } from "../framework/schedules.ts";
/** Check a bounded batch even after a gateway restart. */
export function badgeSchedule(badges: BadgeIntegration): Schedule {
  return {
    name: "badge-workshop-status",
    cron: "* * * * *",
    run: ({ client, renew }) => pollBadges(badges, client.rest, client.user.id, renew),
  };
}
