/** @fileoverview Direct Discord event subscribers to the event's RSVP site. */

import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { messageOf, tagOf, Transient } from "@repo/shared/errors";
import type { Reporter } from "@repo/shared/result/observe";
import { Result } from "better-result";
import { RESTJSONErrorCodes } from "discord-api-types/v10";
import { DiscordAPIError } from "discord.js";

import { defineEvent } from "../framework/events.ts";
import { lumaUrl } from "../integrations/cms.ts";
import type { CmsClient } from "../integrations/cms.ts";

const EVENTS_ORIGIN = "https://events.purduehackers.com";
const URL_PATTERN = /https?:\/\/[^\s<>]+/giu;
const TRAILING_PUNCTUATION = /[)\].,!?;]+$/u;
const CMS_MARKER = /^#cms-event-(.+)$/iu;

/** Prefer the website sync's marked page over incidental description links. */
function rsvpLinks(description: string | null, location: string | null | undefined) {
  // The sync writes a marked URL on its own line. Keep the last such line
  // without trimming a valid ID suffix.
  let markedPage: URL | undefined;
  let markedId: string | undefined;
  for (const line of (description ?? "").split("\n")) {
    const url = URL.parse(line.trim());
    if (url?.origin !== EVENTS_ORIGIN || !url.pathname.startsWith("/events/")) continue;
    const encoded = CMS_MARKER.exec(url.hash)?.[1];
    if (encoded === undefined) continue;
    const id = Result.try(() => decodeURIComponent(encoded));
    if (Result.isError(id)) continue;
    markedPage = url;
    markedId = id.value;
  }
  if (markedPage !== undefined) {
    markedPage.hash = "";
    return { luma: undefined, website: markedPage.href, cmsEventId: markedId };
  }

  let luma: string | undefined;
  let website: URL | undefined;
  let eventPage: URL | undefined;

  for (const match of `${description ?? ""}\n${location ?? ""}`.match(URL_PATTERN) ?? []) {
    const url = URL.parse(match.replace(TRAILING_PUNCTUATION, ""));
    if (url === null) continue;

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
  let instruction = "please RSVP on our events website too:";
  if (provider === "luma") {
    instruction = "please RSVP on Luma too:";
  } else if (url === EVENTS_ORIGIN || url === `${EVENTS_ORIGIN}/`) {
    instruction = "find the event on our events website and RSVP there too:";
  }
  return (
    `Hey there, it looks like you're interested in **${name}** on Discord!! :D\n\n` +
    `You're almost there!! Discord's Interested button doesn't count as an RSVP, so ${instruction}\n\n` +
    `${url}\n\n` +
    "Cheers! ^•^"
  );
}

/** Send one RSVP reminder per event and user. Fall back to the website if the CMS fails. */
export function rsvpReminder(deps: {
  readonly cms: Pick<CmsClient, "getEventLumaUrl">;
  readonly reporter: Reporter;
}) {
  return defineEvent({
    name: "rsvp-reminder",
    kind: "scheduledEventUserAdd",
    dedupKey: ({ event, user }) => `${event.id}:${user.id}`,
    handle: async ({ event, user }) => {
      if (event.guildId !== DISCORD_GUILD_ID) return Result.ok(undefined);

      const content = await Result.tryPromise({
        try: async () => {
          const fullEvent = event.partial ? await event.fetch() : event;
          const links = rsvpLinks(fullEvent.description, fullEvent.entityMetadata?.location);
          let luma = links.luma;
          if (links.cmsEventId !== undefined) {
            const found = await deps.cms.getEventLumaUrl(links.cmsEventId);
            if (Result.isError(found)) {
              deps.reporter.emit({
                op: "rsvp-reminder.cms",
                status: "error",
                errorTag: tagOf(found.error),
                errorMessage: messageOf(found.error),
                attributes: { eventId: fullEvent.id },
              });
            } else {
              luma = found.value;
            }
          }

          const target = luma ?? links.website ?? EVENTS_ORIGIN;
          const provider = luma === undefined ? "website" : "luma";
          return reminder(fullEvent.name, target, provider);
        },
        catch: (cause) =>
          new Transient({ operation: "prepare Discord RSVP reminder", detail: messageOf(cause) }),
      });
      if (Result.isError(content)) return content;

      const sent = await Result.tryPromise(() =>
        user.send({ content: content.value, allowedMentions: { parse: [] } }),
      );
      if (Result.isOk(sent)) return Result.ok(undefined);

      const { cause } = sent.error;
      if (
        cause instanceof DiscordAPIError &&
        (cause.code === RESTJSONErrorCodes.CannotSendMessagesToThisUser ||
          cause.code === RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds)
      ) {
        console.info(`Discord refused an RSVP DM to ${user.id} for event ${event.id}`);
        return Result.ok(undefined);
      }
      return Result.err(
        new Transient({ operation: "send Discord RSVP reminder", detail: messageOf(cause) }),
      );
    },
  });
}
