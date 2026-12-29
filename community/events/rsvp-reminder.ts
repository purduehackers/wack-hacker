/** @fileoverview Direct Discord event subscribers to the event's RSVP site. */

import { createHash } from "node:crypto";

import { Result } from "better-result";
import { RESTJSONErrorCodes } from "discord-api-types/v10";
import {
  DiscordAPIError,
  escapeMarkdown,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus,
  type GuildScheduledEvent,
  type MessageCreateOptions,
} from "discord.js";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { messageOf, tagOf, Transient } from "../../shared/core/errors.ts";
import type { Reporter } from "../core/result/observe.ts";
import { defineEvent } from "../framework/events.ts";
import type { HackNightSettings } from "../hack.ts";
import { lumaUrl } from "../integrations/cms.ts";
import type { CmsClient } from "../integrations/cms.ts";
import { reserveEventWrite, type EventWriter } from "../schedules/website-event-sync-claim.ts";

const EVENTS_ORIGIN = "https://events.purduehackers.com";
const URL_PATTERN = /https?:\/\/[^\s<>]+/giu;
const TRAILING_PUNCTUATION = /[)\].,!?;]+$/u;
const CMS_MARKER = /^#cms-event-(.+)$/iu;

/** The sync writes the official link last. Earlier links can refer to unrelated events. */
function officialPage(line: string) {
  const url = URL.parse(line.trim());
  if (
    url?.origin !== EVENTS_ORIGIN ||
    url.username ||
    url.password ||
    !url.pathname.startsWith("/events/")
  )
    return [];
  const encoded = CMS_MARKER.exec(url.hash)?.[1];
  if (encoded === undefined) return [];
  const id = Result.try(() => decodeURIComponent(encoded));
  if (Result.isError(id) || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id.value)) return [];
  url.hash = "";
  return [{ luma: undefined, website: url.href, cmsEventId: id.value }];
}

function rsvpLinks(description: string | null, location: string | null | undefined) {
  const official = description?.split("\n").flatMap(officialPage).at(-1);
  if (official) return official;

  let luma: string | undefined;
  let website: URL | undefined;
  let eventPage: URL | undefined;

  for (const match of `${description ?? ""}\n${location ?? ""}`.match(URL_PATTERN) ?? []) {
    const url = URL.parse(match.replace(TRAILING_PUNCTUATION, ""));
    if (!url || url.username || url.password) continue;

    luma ??= lumaUrl(url.href);
    if (url.origin !== EVENTS_ORIGIN) continue;
    website ??= url;
    if (!url.pathname.startsWith("/events/")) continue;
    eventPage ??= url;
  }

  const chosen = eventPage ?? website;
  if (chosen !== undefined) chosen.hash = "";
  return {
    luma,
    website: chosen?.href,
    cmsEventId: undefined,
  };
}

function reminder(name: string, url: string, provider: "luma" | "website"): string {
  let instruction = "please RSVP on our events website too.";
  if (provider === "luma") {
    instruction = "please RSVP on Luma too.";
  } else if (url === EVENTS_ORIGIN || url === `${EVENTS_ORIGIN}/`) {
    instruction = "find the event on our events website and RSVP there too.";
  }
  return (
    `Hey there, it looks like you're interested in **${escapeMarkdown(name)}** on Discord!! :D\n\n` +
    `You're almost there!! Discord's Interested button doesn't count as an RSVP, so ${instruction}\n\n` +
    `${url}\n\n` +
    "Cheers! ^•^"
  );
}

interface ReminderSettings extends EventWriter, Pick<HackNightSettings, "sync" | "rsvpEventIds"> {
  readonly cms: Pick<CmsClient, "getEventLumaUrl">;
  readonly reporter: Reporter;
}

type Listing = Pick<
  GuildScheduledEvent,
  | "id"
  | "guildId"
  | "name"
  | "description"
  | "entityMetadata"
  | "channelId"
  | "entityType"
  | "status"
  | "privacyLevel"
  | "scheduledStartTimestamp"
>;

interface Subscriber {
  readonly id: string;
  readonly bot: boolean;
  readonly interested: () => Promise<boolean>;
  readonly send: (payload: MessageCreateOptions) => Promise<unknown>;
}

function active(settings: ReminderSettings, event: Listing) {
  return (
    event.guildId === DISCORD_GUILD_ID &&
    (settings.sync || settings.rsvpEventIds.includes(event.id)) &&
    event.entityType === GuildScheduledEventEntityType.External &&
    !event.channelId &&
    event.privacyLevel === GuildScheduledEventPrivacyLevel.GuildOnly &&
    event.status === GuildScheduledEventStatus.Scheduled
  );
}

/** A marked link belongs to this event. An incidental Luma URL may refer to a different event. */
async function content(deps: ReminderSettings, event: Listing) {
  const links = rsvpLinks(event.description, event.entityMetadata?.location);
  let luma = links.luma;
  if (links.cmsEventId !== undefined) {
    const found = await deps.cms.getEventLumaUrl(links.cmsEventId);
    if (Result.isError(found)) {
      deps.reporter.emit({
        op: "rsvp-reminder.cms",
        status: "error",
        errorTag: tagOf(found.error),
        attributes: { eventId: event.id },
      });
    } else luma = found.value;
  }
  const url = URL.parse(luma ?? "");
  const checked = url && !url.username && !url.password ? lumaUrl(url.href) : undefined;
  const destination = checked ?? links.website ?? EVENTS_ORIGIN;
  return reminder(event.name, destination, checked ? "luma" : "website");
}

/** Retain the reservation even when Discord accepts a DM but the gateway loses the reply. */
export async function deliverReminder(
  deps: ReminderSettings,
  event: Listing,
  attendee: Subscriber,
) {
  const start = event.scheduledStartTimestamp;
  if (!active(deps, event) || !start || start <= Date.now() || attendee.bot)
    return Result.ok(undefined);
  const prepared = await Result.tryPromise({
    try: async () => {
      const text = await content(deps, event);
      if (!(await attendee.interested())) return "";
      return text;
    },
    catch: (cause) =>
      new Transient({ operation: "prepare RSVP reminder", detail: messageOf(cause) }),
  });
  if (Result.isError(prepared)) return prepared;
  if (!prepared.value || !active(deps, event)) return Result.ok(undefined);
  const id = event.id + ":" + attendee.id;
  const nonce = createHash("sha256").update(id).digest("hex").slice(0, 24);
  const claimed = await reserveEventWrite(deps, "rsvp", id, start, Date.now());
  if (Result.isError(claimed)) return claimed;
  if (!claimed.value) return Result.ok(undefined);
  const sent = await Result.tryPromise(() =>
    attendee.send({
      content: prepared.value,
      allowedMentions: { parse: [] },
      nonce,
      enforceNonce: true,
    }),
  );
  if (Result.isOk(sent)) return Result.ok(undefined);
  const { cause } = sent.error;
  if (
    cause instanceof DiscordAPIError &&
    (cause.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser ||
      cause.code === RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds)
  )
    return Result.ok(undefined);
  return Result.err(
    new Transient({ operation: "send RSVP reminder", detail: "Unknown delivery outcome" }),
  );
}

/** Query the current subscriber at the requested snowflake without paging through the guild. */
export function rsvpReminder(deps: ReminderSettings) {
  return defineEvent({
    name: "rsvp-reminder",
    kind: "scheduledEventUserAdd",
    dedupKey: ({ event, user }) => `${event.id}:${user.id}`,
    handle: async ({ event, user }, context) => {
      if (
        event.guildId !== DISCORD_GUILD_ID ||
        !(deps.sync || deps.rsvpEventIds.includes(event.id)) ||
        user.bot ||
        event.client.user.id !== context.botUserId ||
        user.client.user.id !== context.botUserId ||
        !(await context.renew())
      )
        return Result.ok(undefined);
      const fresh = await Result.tryPromise({
        try: () => event.fetch(true),
        catch: () => new Transient({ operation: "read event", detail: "Event inaccessible" }),
      });
      if (Result.isError(fresh)) return fresh;
      const listing = fresh.value;
      if (listing.id !== event.id || listing.guildId !== DISCORD_GUILD_ID)
        return Result.ok(undefined);
      return deliverReminder(
        {
          ...deps,
          renew: async () => (await deps.renew()) && context.renew(),
        },
        listing,
        {
          id: user.id,
          bot: user.bot,
          interested: async () => {
            const before = Result.try(() => String(BigInt(user.id) - 1n));
            if (Result.isError(before)) return false;
            const options = {
              after: before.value,
              limit: 1,
              withMember: true,
            } as const;
            const page = await listing.fetchSubscribers(options);
            const subscriber = page.get(user.id);
            return (
              subscriber?.guildScheduledEventId === event.id &&
              subscriber.member?.id === user.id &&
              subscriber.member.guild.id === DISCORD_GUILD_ID &&
              !subscriber.user.bot
            );
          },
          send: (payload) => user.send(payload),
        },
      );
    },
  });
}
