/** @fileoverview Publish the next Hack Night, then create Discord events from the website. */

import { Result } from "better-result";
import { GuildScheduledEventEntityType, GuildScheduledEventPrivacyLevel } from "discord.js";
import type { GuildScheduledEvent, GuildScheduledEventCreateOptions } from "discord.js";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { InvalidInput, messageOf, Transient } from "../../shared/core/errors.ts";
import type { Schedule } from "../framework/schedules.ts";
import type { HackNightSettings } from "../hack.ts";
import type { CmsClient, CmsError, CmsSyncEvent } from "../integrations/cms.ts";
import { reserveEventWrite, type EventWriter } from "./website-event-sync-claim.ts";

const DESCRIPTION_LIMIT = 1_000;
const EVENTS_ORIGIN = "https://events.purduehackers.com";
const HACK_NIGHT_NAME = /^hack night\s+\d+\.\d+(?:\.\d+)?(?=$|[\s:])/iu;
const PUBLICATION_LOOKAHEAD_MS = 7 * 24 * 60 * 60 * 1_000;

interface LexicalNode {
  readonly type?: string | undefined;
  readonly text?: string | undefined;
  readonly children?: readonly LexicalNode[] | undefined;
}
const lexicalNodeSchema: z.ZodType<LexicalNode> = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
  // Ignore malformed children without dropping valid siblings.
  children: z
    .array(
      z.transform((value): LexicalNode => {
        const child = lexicalNodeSchema.safeParse(value);
        return child.success ? child.data : {};
      }),
    )
    .optional(),
});
const richTextSchema = z.object({ root: lexicalNodeSchema });

/** Lexical containers preserve paragraph breaks and inline text adjacency. */
function lexicalText(node: LexicalNode): string {
  if (node.type === "linebreak") return "\n";
  const text = node.text ?? (node.children ?? []).map(lexicalText).join("");
  return ["paragraph", "heading", "listitem"].includes(node.type ?? "") ? `${text}\n` : text;
}

function descriptionText(value: unknown): string {
  const plain = z.string().safeParse(value);
  if (plain.success) return plain.data.trim();
  const rich = richTextSchema.safeParse(value);
  return rich.success ? lexicalText(rich.data.root).trim() : "";
}

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

export interface WebsiteEvent {
  readonly sourceUrl: string;
  readonly options: GuildScheduledEventCreateOptions;
}

/** Only published future events with explicit, valid start and end times are eligible. */
export function websiteEvent(event: CmsSyncEvent, now: Date): Result<WebsiteEvent, InvalidInput> {
  const invalid = (issue: string) =>
    Result.err(new InvalidInput({ subject: `CMS event ${event.id}`, issues: [issue] }));
  const start = Date.parse(event.start ?? "");
  const end = Date.parse(event.end ?? "");
  if (
    !event.published ||
    !Number.isFinite(start) ||
    start <= now.getTime() ||
    !Number.isFinite(end) ||
    end <= start
  ) {
    return invalid("expected a published event with a future start and a later end");
  }
  const name = event.name?.trim();
  const slug = event.slug?.trim();
  const category = event.eventType?.trim().toLowerCase();
  if (!name || !slug || !category) return invalid("missing name, slug or category");

  const sourceUrl = `${EVENTS_ORIGIN}/events/${encodeURIComponent(category)}/${encodeURIComponent(slug)}`;
  // The id survives a title, slug, or category change.
  const footer = `${sourceUrl}#cms-event-${encodeURIComponent(String(event.id))}`;
  if (footer.length > DESCRIPTION_LIMIT) return invalid("source link exceeds Discord's limit");
  const text = descriptionText(event.description);
  const available = DESCRIPTION_LIMIT - footer.length - 2;
  const description = text && available > 1 ? `${truncate(text, available)}\n\n${footer}` : footer;

  return Result.ok({
    sourceUrl,
    options: {
      name: truncate(name, 100),
      scheduledStartTime: start,
      scheduledEndTime: end,
      privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
      entityType: GuildScheduledEventEntityType.External,
      entityMetadata: {
        location: truncate(event.location_name?.trim() || "See event website", 100),
      },
      description,
      reason: "Daily sync of published website events",
    },
  });
}

type ExistingEvent = Pick<GuildScheduledEvent, "name" | "description" | "scheduledStartTimestamp">;

/** Match stable CMS identity, an existing website link, or a manually created equivalent. */
function alreadyExists(
  existing: ExistingEvent,
  source: CmsSyncEvent,
  event: WebsiteEvent,
): boolean {
  const foundLinks = (existing.description ?? "").match(/https?:\/\/[^\s<>]+/g) ?? [];
  const marker = `#cms-event-${encodeURIComponent(String(source.id))}`;
  return (
    foundLinks.some((link) => {
      const url = URL.parse(link.replace(/[)\].,]+$/, ""));
      return (
        url?.origin === EVENTS_ORIGIN &&
        (url.hash === marker ||
          `${url.origin}${url.pathname.replace(/\/$/, "")}` === event.sourceUrl)
      );
    }) ||
    (existing.name.trim().toLowerCase() === event.options.name.toLowerCase() &&
      existing.scheduledStartTimestamp === event.options.scheduledStartTime)
  );
}

export interface WebsiteEventSyncDeps extends EventWriter {
  readonly sync: boolean;
  readonly cms: Pick<CmsClient, "listUpcomingEvents" | "publishEvent">;
  readonly events: {
    readonly list: () => Promise<Result<readonly ExistingEvent[], Transient>>;
    readonly create: (
      options: GuildScheduledEventCreateOptions,
    ) => Promise<Result<ExistingEvent, Transient>>;
  };
}

/** An imminent live Hack Night blocks publication of later drafts. */
async function publishNext(
  deps: WebsiteEventSyncDeps,
  upcoming: CmsSyncEvent[],
  now: Date,
): Promise<Result<void, CmsError | InvalidInput>> {
  const next = upcoming.find(
    (event) =>
      HACK_NIGHT_NAME.test(event.name?.trim() ?? "") &&
      Date.parse(event.start ?? "") > now.getTime() &&
      Date.parse(event.start ?? "") <= now.getTime() + PUBLICATION_LOOKAHEAD_MS,
  );
  if (next && next.published !== undefined && !next.published) {
    const record = { ...next, published: true };
    const details = websiteEvent(record, now);
    if (Result.isError(details)) return Result.err(details.error);
    const claimed = await reserveEventWrite(
      deps,
      "publish",
      String(next.id),
      Date.parse(next.start ?? ""),
      now.getTime(),
    );
    if (Result.isError(claimed)) return claimed;
    if (claimed.value) {
      const published = await deps.cms.publishEvent(next);
      if (Result.isError(published)) return published;
      upcoming[upcoming.indexOf(next)] = record;
    } else
      return Result.err(
        new Transient({ operation: "publish CMS event", detail: "Pending reconciliation" }),
      );
  }
  return Result.ok(undefined);
}

/** Re-reading both providers recovers prior writes when their acknowledgements were lost. */
export async function syncWebsiteEvents(deps: WebsiteEventSyncDeps, now = new Date()) {
  if (!deps.sync || !(await deps.renew())) return Result.ok(undefined);
  const listed = await deps.cms.listUpcomingEvents(now);
  if (Result.isError(listed)) return listed;
  const upcoming = [...listed.value];
  const failures: string[] = [];
  const publication = await publishNext(deps, upcoming, now);
  if (Result.isError(publication)) failures.push(publication.error.message);

  const current = await deps.events.list();
  if (Result.isError(current)) return current;
  const existing = [...current.value];
  const initialCount = existing.length;
  const attemptedIds = new Set<string>();
  for (const source of upcoming) {
    if (!source.published) continue;
    const eligible = websiteEvent(source, now);
    if (Result.isError(eligible)) {
      console.warn(`website-event-sync: skipped ${eligible.error.message}`);
      continue;
    }
    const event = eligible.value;
    const sourceId = String(source.id);
    if (
      attemptedIds.has(sourceId) ||
      existing.some((candidate) => alreadyExists(candidate, source, event))
    ) {
      continue;
    }
    // Discord can accept a POST even when the response never arrives. Attempt each id only once.
    attemptedIds.add(sourceId);
    const claimed = await reserveEventWrite(
      deps,
      "create",
      sourceId,
      Date.parse(source.start ?? ""),
      now.getTime(),
    );
    if (Result.isError(claimed)) return claimed;
    if (!claimed.value) {
      failures.push("Discord creation still needs reconciliation for CMS event " + sourceId);
      continue;
    }
    const created = await deps.events.create(event.options);
    if (Result.isError(created)) failures.push(`CMS event ${sourceId}: ${created.error.message}`);
    else existing.push(created.value);
  }
  console.info(`website-event-sync: created ${existing.length - initialCount} event(s)`);
  // Report all failures together so one bad event cannot starve the rest.
  if (failures.length > 0) {
    return Result.err(
      new Transient({ operation: "sync website events to Discord", detail: failures.join("\n") }),
    );
  }
  return Result.ok(undefined);
}

/** Only the current gateway can own an exclusive guild-wide event sync. */
export function websiteEventSync(
  deps: HackNightSettings & EventWriter & { readonly cms: WebsiteEventSyncDeps["cms"] },
) {
  return {
    name: "website-event-sync",
    cron: "0 9 * * *",
    run: async ({ client, renew }) => {
      if (!deps.sync || !(await renew())) return Result.ok(undefined);
      const guild = await Result.tryPromise({
        try: () => client.guilds.fetch(DISCORD_GUILD_ID),
        catch: (cause) =>
          new Transient({ operation: "fetch Discord guild", detail: messageOf(cause) }),
      });
      if (Result.isError(guild)) return guild;
      if (guild.value.id !== DISCORD_GUILD_ID || guild.value.client.user.id !== client.user.id)
        return Result.err(
          new Transient({ operation: "sync events", detail: "Discord scope mismatch" }),
        );
      const calendar = guild.value.scheduledEvents;
      return syncWebsiteEvents({
        ...deps,
        renew: async () => (await deps.renew()) && renew(),
        events: {
          list: () =>
            Result.tryPromise({
              try: async () => [...(await calendar.fetch({ cache: false })).values()],
              catch: (cause) =>
                new Transient({ operation: "list Discord events", detail: messageOf(cause) }),
            }),
          create: (options) =>
            Result.tryPromise({
              try: () => calendar.create(options),
              catch: (cause) =>
                new Transient({ operation: "create Discord event", detail: messageOf(cause) }),
            }),
        },
      });
    },
  } satisfies Schedule;
}
