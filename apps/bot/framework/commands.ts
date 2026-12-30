/**
 * The gateway delivers slash commands as discord.js interactions.
 * Handlers return a Result so the dispatcher can report failures and
 * send a private reply even after a handler defers the interaction.
 */

import type { KnownError } from "@wack/io/errors.ts";
import type { Result } from "better-result";
import type { ChatInputCommandInteraction, SlashCommandBuilder } from "discord.js";

/** Recheck the caller, destination and gateway lease before each delayed effect. */
export interface CommandRuntime {
  readonly renew: () => Promise<boolean>;
}

export interface SlashCommand {
  readonly builder: SlashCommandBuilder;
  readonly execute: (
    interaction: ChatInputCommandInteraction,
    runtime?: CommandRuntime,
  ) => Promise<Result<void, KnownError>>;
}
