/** @fileoverview Compare the same public Hack Night in both calendars before drafting an organizer note. */
import { createHash } from "node:crypto";

import { Result } from "better-result";
import {
  type FetchGuildScheduledEventsOptions,
  type GuildScheduledEvent,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus,
  type TextChannel,
} from "discord.js";

import { guildId } from "../shared/access.ts";
import { EventUnavailable, publishedNight, type ReadFeed } from "../shared/event-feed.ts";
import { discordId } from "../shared/policy.ts";
import { routineLeaseMs } from "../shared/routine-store.ts";

type Listing = Pick<
  GuildScheduledEvent,
  | "id"
  | "guildId"
  | "name"
  | "description"
  | "scheduledStartTimestamp"
  | "channelId"
  | "entityMetadata"
  | "entityType"
  | "status"
  | "privacyLevel"
>;
interface Calendar extends Pick<TextChannel, "guildId"> {
  guild: {
    scheduledEvents: {
      fetch(options: FetchGuildScheduledEventsOptions): Promise<ReadonlyMap<string, Listing>>;
    };
  };
}
const edition = /^hack\s*night\s+(\d{1,4}(?:\.\d{1,4}){1,2})(?=$|[\s:])/iu;
const local = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Indiana/Indianapolis",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

/** An old sync link can rule out a superficially identical Discord title. */
function sameEvent(record: Listing, version: string, source: string, now: number) {
  const references =
    record.description?.match(
      /https:\/\/events\.purduehackers\.com\/events\/hack-night\/[a-z0-9.-]+/giu,
    ) ?? [];
  return (
    record.guildId === guildId &&
    discordId.safeParse(record.id).success &&
    record.status === GuildScheduledEventStatus.Scheduled &&
    record.privacyLevel === GuildScheduledEventPrivacyLevel.GuildOnly &&
    record.entityType === GuildScheduledEventEntityType.External &&
    !record.channelId &&
    !!record.scheduledStartTimestamp &&
    Number.isSafeInteger(record.scheduledStartTimestamp) &&
    Number.isFinite(new Date(record.scheduledStartTimestamp).getTime()) &&
    record.scheduledStartTimestamp > now &&
    edition.exec(record.name.trim())?.[1] === version &&
    references.every((link) => link === source)
  );
}

/** Drop placeholders, URLs, mentions and arbitrary formatting from calendar fields. */
function location(value?: string | null) {
  const name = value?.trim().replace(/\s+/gu, " ");
  return name &&
    name.length <= 60 &&
    /^[\p{L}\p{N}]+(?:[- ,]+[\p{L}\p{N}]+){0,5}$/u.test(name) &&
    !/^(?:see event website|tbd|tba)$/iu.test(name)
    ? name
    : "";
}

function whenWhere(at: number, place: string) {
  return local.format(at) + (place ? " in `" + place + "`" : "");
}

/** Repeated observations of the same discrepancy share one occurrence, even after a restart. */
async function compare(
  room: Calendar,
  now: number,
  read: ReadFeed,
  purpose: "conflict" | "answer",
): Promise<Result<{ key: string; text: string } | undefined, EventUnavailable>> {
  if (room.guildId !== guildId) return Result.err(new EventUnavailable());
  const timeout = AbortSignal.timeout(5000);
  const site = await publishedNight(new Date(now), timeout, read);
  if (Result.isError(site)) return Result.err(site.error);
  const page = site.value;
  const version = edition.exec(page.name.trim())?.[1];
  if (!version || (/^\d+(?:\.\d+)+$/u.test(page.slug) && page.slug !== version))
    return Result.err(new EventUnavailable());
  const records = await Result.tryPromise(() =>
    room.guild.scheduledEvents.fetch({ cache: false, withUserCount: false }),
  );
  if (timeout.aborted || Result.isError(records)) return Result.err(new EventUnavailable());
  const matches = [...records.value.values()].filter((item) =>
    sameEvent(item, version, page.source, now),
  );
  const listing = matches[0];
  if (matches.length !== 1 || !listing?.scheduledStartTimestamp)
    return Result.err(new EventUnavailable());
  const webRoom = location(page.location_name);
  const discordRoom = location(listing.entityMetadata?.location);
  const webStart = Date.parse(page.start);
  const discordStart = listing.scheduledStartTimestamp;
  // Either listing starting during the writer's final lease would make this draft stale.
  if (Math.min(webStart, discordStart) <= now + routineLeaseMs) return Result.ok(undefined);
  const timeMismatch = Math.floor(webStart / 60_000) !== Math.floor(discordStart / 60_000);
  const roomMismatch =
    webRoom && discordRoom && webRoom.toLowerCase() !== discordRoom.toLowerCase();
  const differs = !!(timeMismatch || roomMismatch);
  if ((purpose === "conflict") !== differs) return Result.ok(undefined);
  const link = "https://discord.com/events/" + guildId + "/" + listing.id;
  const label = "Hack Night " + version;
  const proposed = whenWhere(webStart, webRoom);
  if (!differs)
    return Result.ok({
      key: listing.id,
      text:
        label +
        " starts on " +
        whenWhere(webStart, discordRoom && webRoom) +
        ". <" +
        page.source +
        "> <" +
        link +
        ">",
    });
  const text = [
    label + " has conflicting listings.",
    "[Website](<" + page.source + ">) — " + proposed,
    "[Discord](<" + link + ">) — " + whenWhere(discordStart, discordRoom),
    "Draft if the website is correct",
    "> " + label + " starts on " + proposed + ".",
  ].join("\n");
  const evidence = [
    version,
    page.source,
    listing.id,
    Math.floor(webStart / 60_000),
    Math.floor(discordStart / 60_000),
    webRoom.toLowerCase(),
    discordRoom.toLowerCase(),
  ];
  const key = createHash("sha256").update(JSON.stringify(evidence)).digest("hex").slice(0, 48);
  return Result.ok({ key, text });
}

/** An unavailable calendar never warrants a post. A later observation retries both reads. */
export async function auditEvent(room: Calendar, now: number, read: ReadFeed = fetch) {
  const result = await compare(room, now, read, "conflict");
  return result.match({ ok: (finding) => finding, err: () => undefined });
}

/** Only quote details that agree across the public site and the guild calendar. */
export async function checkedNight(room: Calendar, now: number, read: ReadFeed = fetch) {
  const result = await compare(room, now, read, "answer");
  return result.match({ ok: (finding) => finding?.text, err: () => undefined });
}
