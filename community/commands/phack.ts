/**
 * @fileoverview Organizers use /phack to create short links on phack.rs.
 * Retry random slugs only when the writer confirms a collision.
 */

import { MessageFlags, SlashCommandBuilder } from "discord.js";
import type { ChatInputCommandInteraction } from "discord.js";

import { UserRole, roleAtLeast } from "../../shared/core/discord/index.ts";
import { Forbidden, Transient } from "../../shared/core/errors.ts";
import type {
  CreateLinkError,
  CreateLinkOutcome,
  PhackLinkWriter,
} from "../../shared/core/phack-links.ts";
import { PHACK_RESERVED_SLUGS, PHACK_SLUG_PATTERN } from "../../shared/core/phack.ts";
import { Result } from "../../shared/core/result/index.ts";
import type { CommandRuntime, SlashCommand } from "../framework/commands.ts";
import { roleOf } from "../utils/roles.ts";

const RANDOM_SLUG_CHARACTERS = "abcdefghijklmnopqrstuvwxyz0123456789";
const RANDOM_SLUG_LENGTH = 8;
const MAX_RANDOM_SLUG_ATTEMPTS = 5;

export const builder = new SlashCommandBuilder();
builder
  .setName("phack")
  .setDescription("Create a phack.rs short link (organizers only)")
  .addStringOption((option) =>
    option
      .setName("destination")
      .setDescription("Full destination URL, starting with https://")
      .setRequired(true)
      .setMaxLength(2048),
  )
  .addStringOption((option) =>
    option
      .setName("slug")
      .setDescription("Optional short path. Defaults to a random 8-character code")
      .setRequired(false)
      .setMaxLength(64),
  );

function randomSlug(): string {
  let slug = "";
  while (slug.length < RANDOM_SLUG_LENGTH) {
    const sample = crypto.getRandomValues(new Uint8Array(RANDOM_SLUG_LENGTH - slug.length));
    for (const byte of sample) {
      // Reject the top four values so each character has equal probability.
      if (byte < 252) slug += RANDOM_SLUG_CHARACTERS.charAt(byte % RANDOM_SLUG_CHARACTERS.length);
    }
  }
  return slug;
}

/** Surface the pinned slug even when a new command generated a different random candidate. */
function outcomeMessage({ kind, slug }: CreateLinkOutcome) {
  switch (kind) {
    case "created":
      return `Created https://phack.rs/${slug}.`;
    case "same":
      return `https://phack.rs/${slug} already points to that destination.`;
    case "exists":
      return `https://phack.rs/${slug} already exists. Choose another slug.`;
    case "unverified":
      return `I couldn’t verify https://phack.rs/${slug}. Check that link before creating another one. Repeating the command will only check this link.`;
  }
}

/** A confirmed collision allows another slug. A lost write response requires verification. */
export async function createShortLink(
  interaction: Pick<ChatInputCommandInteraction, "member" | "options">,
  writer: PhackLinkWriter,
  runtime?: CommandRuntime,
): Promise<Result<string, Forbidden | CreateLinkError>> {
  const role = roleOf(interaction);
  if (!roleAtLeast(role, UserRole.Organizer)) {
    return Result.err(
      new Forbidden({ required: UserRole.Organizer, actual: role, subject: "/phack" }),
    );
  }

  const destination = URL.parse(interaction.options.getString("destination", true).trim());
  if (destination?.protocol !== "https:" || destination.username || destination.password) {
    return Result.ok("Enter a full https:// URL without embedded credentials.");
  }

  const providedSlug = interaction.options.getString("slug")?.trim();
  if (
    providedSlug !== undefined &&
    (!PHACK_SLUG_PATTERN.test(providedSlug) || PHACK_RESERVED_SLUGS.has(providedSlug.toLowerCase()))
  ) {
    return Result.ok(
      "Use 2–64 letters, numbers, or hyphens, starting and ending with a letter or number.",
    );
  }

  const attempts = providedSlug === undefined ? MAX_RANDOM_SLUG_ATTEMPTS : 1;
  for (let index = 0; index < attempts; index++) {
    const candidate = providedSlug ?? randomSlug();
    if (!runtime || !(await runtime.renew())) {
      return Result.err(
        new Forbidden({ required: "active organizer", actual: "unverified", subject: "/phack" }),
      );
    }
    const created = await writer.create(candidate, destination.href, !providedSlug, runtime.renew);
    if (Result.isError(created)) {
      if (Transient.is(created.error))
        return Result.ok(
          "I couldn’t verify the short-link reservation. Check phack.rs before creating another one.",
        );
      return created;
    }
    if (created.value.kind !== "exists" || providedSlug !== undefined)
      return Result.ok(outcomeMessage(created.value));
  }
  return Result.ok("Could not find an unused random slug. Try again.");
}

/** Validate HTTPS destinations and report the result privately to the organizer. */
export function phackCommand(writer: PhackLinkWriter): SlashCommand {
  return {
    builder,
    execute: async (interaction, runtime) => {
      if (!interaction.deferred) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const outcome = await createShortLink(interaction, writer, runtime);
      if (Result.isError(outcome)) return outcome;
      if (runtime && !(await runtime.renew())) return Result.ok();
      await interaction.editReply(outcome.value);
      return Result.ok(undefined);
    },
  };
}
