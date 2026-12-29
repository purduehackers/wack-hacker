/** @fileoverview Validate the event and the pilot's Friday batch before any Hack Night change. */
import { Result } from "better-result";
import { ChannelType, MessageFlags, SlashCommandBuilder } from "discord.js";
import type { ChatInputCommandInteraction, Client, ThreadChannel } from "discord.js";

import { DISCORD_GUILD_ID, UserRole, roleAtLeast } from "../core/discord/index.ts";
import { Forbidden, InvalidInput, messageOf, Transient, UpstreamError } from "../core/errors.ts";
import type { SlashCommand } from "../framework/commands.ts";
import type { HackNightSettings } from "../hack.ts";
import { isEventSlug, isPermissionDenied, MediaSource } from "../integrations/cms.ts";
import type { CmsClient, CmsEvent } from "../integrations/cms.ts";
import type { EventDirectory } from "../integrations/event-directory.ts";
import { HACK_NIGHT_THREAD_PREFIX, generateEventSlug } from "../integrations/image-drop.ts";
import type { ImageDrop, ImageDropStore } from "../integrations/image-drop.ts";
import { hackNightChannel, hackNightWrite } from "../schedules/hack-night-channel.ts";
import { fridayOfWeek } from "../utils/dates.ts";
import { roleOf } from "../utils/roles.ts";
import { EVENT_OPTION, eventAutocomplete } from "./event-autocomplete.ts";

const DEFAULT_EMOJI = "🌙";
const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
export type HackNightError = Forbidden | InvalidInput | Transient | UpstreamError;

function isSingleEmoji(value: string): boolean {
  return /^(?:\p{RGI_Emoji}|\p{Extended_Pictographic}\uFE0F?)$/v.test(value);
}

/** Strip whole emoji sequences so flags and joined emoji leave no invisible suffix. */
function withEmojiPrefix(currentName: string, emoji: string): string {
  const first = graphemes.segment(currentName)[Symbol.iterator]().next().value?.segment;
  const suffix = first && isSingleEmoji(first) ? currentName.slice(first.length) : currentName;
  return emoji + suffix;
}

export interface DashboardWriter {
  readonly pilot?: boolean;
  readonly setVersion: (
    version: string,
    confirm?: () => Promise<boolean>,
  ) => Promise<Result<undefined, HackNightError>>;
}

export interface HackNightDeps {
  readonly dashboard: DashboardWriter;
  readonly cms?: Pick<CmsClient, "findEventBySlug" | "listImages" | "attachImages">;
  readonly drops: ImageDropStore;
  readonly directory: EventDirectory;
  readonly target: HackNightSettings;
}

export const builder = new SlashCommandBuilder();
builder
  .setName("hack-night")
  .setDescription("Set up or reset Hack Night (organizers only)")
  .addSubcommand((sub) =>
    sub
      .setName("start")
      .setDescription("Set the channel emoji and update the dashboard version")
      .addStringOption((opt) =>
        opt.setName("emoji").setDescription("Channel prefix emoji").setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName("version")
          .setDescription("Hack Night version, such as 7.11 or 7.11-beta")
          .setRequired(true)
          .setMaxLength(64),
      )
      .addStringOption((opt) =>
        opt
          .setName(EVENT_OPTION)
          .setDescription("Published CMS event slug for this week's photos")
          .setAutocomplete(true)
          .setMaxLength(100),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName("reset").setDescription("Reset the channel prefix to the moon emoji"),
  );

function unavailable(operation: string) {
  return Result.err(
    new Transient({ operation, detail: "Cannot verify access to this destination." }),
  );
}

/** Read the channel again before a retry because Discord can lose a successful response. */
export async function renameHackNight(
  client: Client<true>,
  target: HackNightSettings,
  emoji: string,
): Promise<Result<string, Transient>> {
  const current = await hackNightChannel(client, target);
  if (Result.isError(current)) return Result.err(current.error);
  const channel = current.value;
  const desired = withEmojiPrefix(channel.name, emoji);
  if (!target.archive || desired === channel.name) return Result.ok(desired);
  const changed = await hackNightWrite(target, "rename hack night channel", () =>
    channel.setName(desired),
  );
  if (Result.isOk(changed) && changed.value.id === channel.id && changed.value.name === desired)
    return Result.ok(desired);
  const observed = await hackNightChannel(client, target);
  return Result.isOk(observed) && observed.value.name === desired
    ? Result.ok(desired)
    : unavailable("confirm channel rename");
}

interface Linked {
  readonly kind: "linked";
  readonly threadId: string;
  readonly batch: ImageDrop;
  readonly event: CmsEvent;
}

type LinkOutcome = Linked | { readonly kind: "rejected"; readonly message: string };

/** An unrelated or older thread can have the same name. */
export function ownsPhotoThread(
  thread: Pick<
    ThreadChannel,
    "archived" | "locked" | "type" | "name" | "parentId" | "ownerId" | "guildId" | "createdAt"
  >,
  parent: string,
  bot: string,
  batch: string,
) {
  return (
    thread.type === ChannelType.PublicThread &&
    thread.guildId === DISCORD_GUILD_ID &&
    thread.parentId === parent &&
    thread.ownerId === bot &&
    !(thread.archived ?? true) &&
    !(thread.locked ?? true) &&
    thread.name.startsWith(HACK_NIGHT_THREAD_PREFIX) &&
    !!thread.createdAt &&
    generateEventSlug(thread.createdAt) === batch
  );
}

async function canLink(target: HackNightSettings) {
  return target.archive && (await target.canArchive()) && (await target.renew());
}

async function prepareLink(
  client: Client<true>,
  deps: HackNightDeps,
  slug: string,
): Promise<Result<LinkOutcome, HackNightError>> {
  if (!isEventSlug(slug))
    return Result.ok({ kind: "rejected", message: "Use a CMS event slug like `hack-night-9-5`." });
  const { cms, target, drops } = deps;
  if (!cms || !(await canLink(target)))
    return Result.ok({
      kind: "rejected",
      message: "Photo links require an approved public archive channel.",
    });
  const found = await cms.findEventBySlug(slug);
  if (Result.isError(found)) return Result.err(found.error);
  const event = found.value;
  if (!event?.published || event.slug !== slug)
    return Result.ok({
      kind: "rejected",
      message: "I couldn't verify a published event with that slug.",
    });
  const channel = await hackNightChannel(client, target);
  if (Result.isError(channel)) return Result.err(channel.error);
  const active = await Result.tryPromise({
    try: () => channel.value.threads.fetchActive(),
    catch: (cause) => new Transient({ operation: "find photo thread", detail: messageOf(cause) }),
  });
  if (Result.isError(active)) return Result.err(active.error);
  const batch = generateEventSlug(fridayOfWeek(new Date()));
  const matches = [...active.value.threads.values()].filter((thread) =>
    ownsPhotoThread(thread, target.channelId, client.user.id, batch),
  );
  const [thread] = matches;
  if (!thread || matches.length !== 1)
    return Result.ok({
      kind: "rejected",
      message: "I need exactly one active photo thread I created for this Friday.",
    });
  const saved = await drops.get(thread.id);
  if (Result.isError(saved)) return Result.err(saved.error);
  const previous = saved.value;
  if (
    previous?.source !== MediaSource.HackNight ||
    previous.batchId !== batch ||
    (previous.event && previous.event.id !== event.id)
  )
    return Result.ok({
      kind: "rejected",
      message: "I couldn't verify this Friday's photo batch for that event.",
    });
  return Result.ok({ kind: "linked", threadId: thread.id, batch: previous, event });
}

/** A retry preserves the batch and attaches only gallery entries that the CMS still lacks. */
async function link(deps: HackNightDeps, tonight: Linked): Promise<Result<string, HackNightError>> {
  const { threadId, event, batch } = tonight;
  const { drops, target, cms } = deps;
  const prior = await drops.get(threadId);
  if (Result.isError(prior)) return Result.err(prior.error);
  if (
    !cms ||
    prior.value?.batchId !== batch.batchId ||
    prior.value.source !== MediaSource.HackNight ||
    (prior.value.event && prior.value.event.id !== event.id) ||
    !(await canLink(target))
  )
    return unavailable("confirm photo batch");
  const drop = { ...batch, label: event.name, event };
  const stored = await drops.set(threadId, drop);
  if (Result.isError(stored)) return Result.err(stored.error);
  const line = `Linked <#${threadId}> to \`${event.slug}\` for batch \`${batch.batchId}\`.`;
  const listed = await cms.listImages(drop);
  if (Result.isError(listed)) return Result.err(listed.error);
  if (!listed.value.length) return Result.ok(line);
  if (!(await canLink(target))) return unavailable("verify gallery access");
  const attached = await cms.attachImages(
    event.id,
    listed.value.map((image) => image.id),
    target.renew,
  );
  if (Result.isError(attached)) {
    if (!isPermissionDenied(attached.error)) return Result.err(attached.error);
    return Result.ok(
      line +
        " The CMS declined the gallery update. An editor can attach the photos from the media library.",
    );
  }
  return Result.ok(attached.value ? line + ` Attached ${attached.value} earlier photos.` : line);
}

async function run(
  interaction: ChatInputCommandInteraction,
  deps: HackNightDeps,
): Promise<Result<string, HackNightError>> {
  const role = roleOf(interaction);
  if (interaction.guildId !== DISCORD_GUILD_ID || !roleAtLeast(role, UserRole.Organizer))
    return Result.err(
      new Forbidden({ required: UserRole.Organizer, actual: role, subject: "/hack-night" }),
    );
  if (interaction.options.getSubcommand() === "reset")
    return (await renameHackNight(interaction.client, deps.target, DEFAULT_EMOJI)).map((name) =>
      deps.target.archive
        ? `Hack Night reset to **${name}**.`
        : `The reset would name this room **${name}**. The private channel name stays unchanged.`,
    );

  const emoji = interaction.options.getString("emoji", true);
  const input = interaction.options.getString("version", true);
  const slug = interaction.options.getString(EVENT_OPTION)?.trim().toLowerCase();
  if (!isSingleEmoji(emoji)) return Result.ok("Use a single Unicode emoji for the channel prefix.");
  if (!/^v?\d+\.\d+(?:\.\d+)?(?:-[\dA-Za-z]+(?:[.-][\dA-Za-z]+)*)?$/u.test(input))
    return Result.ok("Use a version like `7.0`, `7.11-beta` or `v7.11`.");
  const version = input.replace(/^v/u, "");
  let tonight: Linked | undefined;
  if (slug) {
    const prepared = await prepareLink(interaction.client, deps, slug);
    if (Result.isError(prepared)) return Result.err(prepared.error);
    if (prepared.value.kind === "rejected") return Result.ok(prepared.value.message);
    tonight = prepared.value;
  }
  const renamed = await renameHackNight(interaction.client, deps.target, emoji);
  if (Result.isError(renamed)) return Result.err(renamed.error);
  if (!(await deps.target.renew())) return unavailable("update dashboard");
  const bumped = await deps.dashboard.setVersion(version, deps.target.renew);
  if (Result.isError(bumped))
    return Result.ok(
      (deps.target.archive ? "The channel prefix is set. " : "The channel name is unchanged. ") +
        "I couldn't verify the dashboard update. Run the same command to check it again.",
    );
  const label = deps.dashboard.pilot ? "pilot dashboard" : "dashboard";
  const started = deps.target.archive
    ? `Set **${renamed.value}** and the ${label} version to **${version}**.`
    : `Set the ${label} version to **${version}**. The channel would be **${renamed.value}**. The private room stays unchanged.`;
  if (!tonight) return Result.ok(started);
  const linked = await link(deps, tonight);
  return Result.ok(
    started +
      " " +
      (Result.isOk(linked)
        ? linked.value
        : "I couldn't verify the photo link or gallery update. Run the same command to reconcile them."),
  );
}

/** A command keeps the original caller and checks that caller again after network operations. */
export function hackNightCommand(deps: HackNightDeps) {
  return {
    builder,
    autocomplete: eventAutocomplete(deps.directory),
    execute: async (interaction, runtime) => {
      if (!runtime || !(await runtime.renew())) return unavailable("start Hack Night command");
      if (!interaction.deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const target = {
        ...deps.target,
        renew: async () => (await deps.target.renew()) && runtime.renew(),
      };
      const outcome = await run(interaction, { ...deps, target });
      if (Result.isError(outcome)) return Result.err(outcome.error);
      if (!(await runtime.renew())) return unavailable("report Hack Night status");
      await interaction.editReply({ content: outcome.value, allowedMentions: { parse: [] } });
      return Result.ok(undefined);
    },
  } satisfies SlashCommand;
}
