/**
 * @fileoverview Organizers start or reset Hack Night with /hack-night.
 * Verify the optional CMS event and photo thread before changing anything.
 * Rename the channel before updating the dashboard. Link the photos last so organizers can retry.
 */

import { DISCORD_IDS, UserRole, roleAtLeast } from "@repo/shared/discord";
import { Forbidden, InvalidInput, messageOf, Transient, UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";
import { ChannelType, MessageFlags, SlashCommandBuilder } from "discord.js";
import type { AnyThreadChannel, ChatInputCommandInteraction } from "discord.js";

import type { SlashCommand } from "../framework/commands.ts";
import { isEventSlug, isPermissionDenied } from "../integrations/cms.ts";
import type { CmsClient, CmsEvent } from "../integrations/cms.ts";
import type { EventDirectory } from "../integrations/event-directory.ts";
import {
  HACK_NIGHT_THREAD_PREFIX,
  hackNightDrop,
  resolveDrop,
} from "../integrations/image-drop.ts";
import type { ImageDrop, ImageDropStore } from "../integrations/image-drop.ts";
import { fridayOfWeek } from "../utils/dates.ts";
import { roleOf } from "../utils/roles.ts";
import { EVENT_OPTION, eventAutocomplete } from "./event-autocomplete.ts";

/** 🌙 — the channel's resting state between hack nights. */
const DEFAULT_EMOJI = "\u{1F319}";

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

export type HackNightError = Forbidden | InvalidInput | Transient | UpstreamError;

/**
 * Swaps the leading emoji, leaving the rest of the channel name alone.
 *
 * Strip the whole first emoji, including selectors, modifiers, or joined parts,
 * so replacing it cannot leave an invisible suffix or half a flag behind.
 */
function withEmojiPrefix(currentName: string, emoji: string): string {
  const first = graphemes.segment(currentName)[Symbol.iterator]().next().value?.segment;
  const suffix =
    first !== undefined && isSingleEmoji(first) ? currentName.slice(first.length) : currentName;
  return `${emoji}${suffix}`;
}

/** Limit the prefix to one emoji so a typo cannot rename the entire channel. */
function isSingleEmoji(value: string): boolean {
  // RGI covers flags, skin tones, keycaps, and ZWJ sequences. Also accept a
  // pictograph with an optional selector: Discord can send `⚽️`, although
  // Unicode's recommended spelling of that emoji is just `⚽`.
  return /^(?:\p{RGI_Emoji}|\p{Extended_Pictographic}\uFE0F?)$/v.test(value);
}

/** Hack Night uses major.minor, with an optional patch, tag, and `v` prefix. */
function isVersionString(value: string): boolean {
  return /^v?\d+\.\d+(?:\.\d+)?(?:-[\dA-Za-z]+(?:[.-][\dA-Za-z]+)*)?$/u.test(value);
}

export interface DashboardWriter {
  readonly setVersion: (version: string) => Promise<Result<undefined, HackNightError>>;
}

export interface HackNightDeps {
  readonly dashboard: DashboardWriter;
  readonly cms: CmsClient;
  readonly drops: ImageDropStore;
  readonly directory: EventDirectory;
}

export const builder = new SlashCommandBuilder();
builder
  .setName("hack-night")
  .setDescription("Set up or reset hack night (organizers only)")
  .addSubcommand((sub) =>
    sub
      .setName("start")
      .setDescription("Start hack night: set the channel emoji and bump the dashboard version")
      .addStringOption((opt) =>
        opt
          .setName("emoji")
          .setDescription("The emoji to use as the channel prefix")
          .setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName("version")
          .setDescription("Hack Night version shown on the dashboard (e.g. 7.0, 7.11, or 7.0-beta)")
          .setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName(EVENT_OPTION)
          .setDescription("CMS event slug to file tonight's photos under (optional)")
          .setRequired(false)
          .setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName("reset").setDescription("Reset the channel prefix back to the moon emoji"),
  );

async function hackNightChannel(interaction: ChatInputCommandInteraction, operation: string) {
  return Result.tryPromise({
    try: () => interaction.client.channels.fetch(DISCORD_IDS.channels.HACK_NIGHT),
    catch: (cause) => new Transient({ operation, detail: messageOf(cause) }),
  });
}

function missingChannel() {
  return Result.err(
    new UpstreamError({
      service: "discord",
      status: 404,
      detail: "hack night channel is not a guild text channel",
    }),
  );
}

async function renameChannel(
  interaction: ChatInputCommandInteraction,
  emoji: string,
): Promise<Result<string, HackNightError>> {
  const operation = "rename hack night channel";
  const fetched = await hackNightChannel(interaction, operation);
  if (Result.isError(fetched)) return fetched;
  const channel = fetched.value;
  if (!channel || !channel.isTextBased() || channel.isDMBased()) return missingChannel();

  return Result.tryPromise({
    try: async () => {
      const renamed = await channel.setName(withEmojiPrefix(channel.name, emoji));
      return renamed.name;
    },
    catch: (cause) => new Transient({ operation, detail: messageOf(cause) }),
  });
}

/** Search active threads because chat can push the announcement out of recent messages. */
async function findPhotoThread(
  interaction: ChatInputCommandInteraction,
): Promise<Result<AnyThreadChannel | undefined, HackNightError>> {
  const operation = "find hack night photo thread";
  const fetched = await hackNightChannel(interaction, operation);
  if (Result.isError(fetched)) return fetched;
  const channel = fetched.value;
  if (channel?.type !== ChannelType.GuildText) return missingChannel();

  return Result.tryPromise({
    try: async () => {
      const active = await channel.threads.fetchActive();
      const candidates = [...active.threads.values()].filter((thread) =>
        thread.name.startsWith(HACK_NIGHT_THREAD_PREFIX),
      );
      // Snowflakes order by creation time, so the largest id is tonight's.
      return candidates.sort((left, right) => (left.id < right.id ? 1 : -1))[0];
    },
    catch: (cause) => new Transient({ operation, detail: messageOf(cause) }),
  });
}

/** Pair the event and its thread before the first write. */
interface Linked {
  readonly kind: "linked";
  readonly event: CmsEvent;
  readonly thread: AnyThreadChannel;
}

type LinkOutcome = Linked | { readonly kind: "rejected"; readonly message: string };

/** Resolves the event and the thread. Reads only — nothing here changes anything. */
async function prepareLink(
  interaction: ChatInputCommandInteraction,
  cms: CmsClient,
  slug: string,
): Promise<Result<LinkOutcome, HackNightError>> {
  if (!isEventSlug(slug)) {
    return Result.ok({
      kind: "rejected",
      message: `\`${slug}\` is not an event slug. Slugs are lowercase, like \`hack-night-9-5\`.`,
    });
  }

  const found = await cms.findEventBySlug(slug);
  if (Result.isError(found)) {
    if (!isPermissionDenied(found.error)) return found;
    return Result.ok({
      kind: "rejected",
      message:
        "The CMS will not let me read events. The bot's service account needs the `viewer` " +
        "role before a hack night can be linked to one.",
    });
  }
  if (found.value === undefined) {
    return Result.ok({
      kind: "rejected",
      message: `No CMS event has the slug \`${slug}\`. Check the event's **slug** field in the CMS admin.`,
    });
  }

  const thread = await findPhotoThread(interaction);
  if (Result.isError(thread)) return thread;
  if (thread.value === undefined) {
    return Result.ok({
      kind: "rejected",
      message:
        "There is no open `Hack Night Images` thread to link yet. The Friday 8 PM job opens " +
        "one; start it first, then run this again.",
    });
  }

  return Result.ok({ kind: "linked", event: found.value, thread: thread.value });
}

/**
 * Attaches photos already filed under the drop's batch.
 *
 * A hack night linked after people started posting would otherwise leave the
 * night's first photos in the archive but off the event. One list and one
 * read-modify-write, so it costs the same whether it moves nothing or fifty.
 */
async function backfill(
  deps: HackNightDeps,
  drop: ImageDrop,
  event: CmsEvent,
): Promise<Result<string, HackNightError>> {
  const listed = await deps.cms.listImages(drop);
  if (Result.isError(listed)) return listed;
  if (listed.value.length === 0) return Result.ok("");

  const attached = await deps.cms.attachImages(
    event.id,
    listed.value.map((image) => image.id),
  );
  if (Result.isError(attached)) {
    if (!isPermissionDenied(attached.error)) return attached;
    return Result.ok(
      "The CMS will not let me write the event's gallery, so the photos are filed under the " +
        "batch only — an editor can attach them from the media library.",
    );
  }

  return Result.ok(
    attached.value === 0 ? "" : `Attached ${attached.value} photo(s) already in the thread.`,
  );
}

/**
 * Keep the original batch ID when linking a CMS event.
 * Sunday's leaderboard counts photos from the whole night, including those that predate the link.
 */
async function link(
  deps: HackNightDeps,
  tonight: Linked | undefined,
): Promise<Result<string, HackNightError>> {
  const fallback = hackNightDrop(fridayOfWeek(new Date()));
  if (tonight === undefined) {
    // Organizers can search the media library by batch ID.
    return Result.ok(`Photos: batch \`${fallback.batchId}\` (no CMS event linked)`);
  }

  // Whatever the Friday job recorded, plus the event. Reading it back is what
  // keeps the batch stable when the link happens mid-night.
  const current = await resolveDrop(deps.drops, tonight.thread.id, fallback);
  const drop: ImageDrop = { ...current, label: tonight.event.name, event: tonight.event };

  const stored = await deps.drops.set(tonight.thread.id, drop);
  if (Result.isError(stored)) return stored;

  const line = `Photos: <#${tonight.thread.id}> → **${tonight.event.name}** (batch \`${drop.batchId}\`)`;
  const backfilled = await backfill(deps, drop, tonight.event);
  if (Result.isError(backfilled)) return backfilled;

  return Result.ok(backfilled.value === "" ? line : `${line}\n- ${backfilled.value}`);
}

async function run(
  interaction: ChatInputCommandInteraction,
  deps: HackNightDeps,
): Promise<Result<string, HackNightError>> {
  // Live roles from the interaction, never a cached snapshot.
  const role = roleOf(interaction);
  if (!roleAtLeast(role, UserRole.Organizer)) {
    return Result.err(
      new Forbidden({ required: UserRole.Organizer, actual: role, subject: "/hack-night" }),
    );
  }

  if (interaction.options.getSubcommand() === "reset") {
    return Result.map(
      await renameChannel(interaction, DEFAULT_EMOJI),
      (name) => `Hack night reset. Channel is now **${name}**.`,
    );
  }

  const emoji = interaction.options.getString("emoji", true);
  const versionInput = interaction.options.getString("version", true);
  const slug = interaction.options.getString(EVENT_OPTION)?.trim().toLowerCase();

  if (!isSingleEmoji(emoji)) {
    return Result.ok("Use a single Unicode emoji for the channel prefix, such as ⚽️ or 👩‍💻.");
  }
  if (!isVersionString(versionInput)) {
    return Result.ok(
      "Use a version like `7.0`, `7.11`, `7.0-beta`, or `7.0.0-beta`. " +
        "A patch number, tag, and leading `v` are optional.",
    );
  }

  // The dashboard adds its own `v` prefix.
  const version = versionInput.replace(/^v/u, "");

  // Before the rename, so an unusable `event` option aborts the whole command
  // rather than half-starting a hack night the organizer has to unpick.
  let tonight: Linked | undefined;
  if (slug !== undefined && slug !== "") {
    const prepared = await prepareLink(interaction, deps.cms, slug);
    if (Result.isError(prepared)) return prepared;
    if (prepared.value.kind === "rejected") return Result.ok(prepared.value.message);
    tonight = prepared.value;
  }

  const renamed = await renameChannel(interaction, emoji);
  if (Result.isError(renamed)) return renamed;

  // Second, so a failed rename never advertises a hack night the channel does
  // not reflect. Re-running the command is safe.
  const bumped = await deps.dashboard.setVersion(version);
  if (Result.isError(bumped)) return bumped;

  const linked = await link(deps, tonight);
  if (Result.isError(linked)) return linked;

  return Result.ok(
    `Hack night started.\n- Channel: **${renamed.value}**\n- Version: **${version}**\n- ${linked.value}`,
  );
}

/** Check the caller's current roles before starting or resetting Hack Night. */
export function hackNightCommand(deps: HackNightDeps) {
  return {
    builder,
    autocomplete: eventAutocomplete(deps.directory),
    execute: async (interaction) => {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const outcome = await run(interaction, deps);
      if (Result.isError(outcome)) return Result.err(outcome.error);

      await interaction.editReply(outcome.value);
      return Result.ok(undefined);
    },
  } satisfies SlashCommand;
}
