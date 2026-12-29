/**
 * The gateway delivers slash commands as discord.js interactions.
 * Handlers return a Result so the dispatcher can report failures and
 * send a private reply even after a handler defers the interaction.
 */

import type { Result } from "better-result";
import type {
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
} from "discord.js";

import type { KnownError } from "../../shared/core/errors.ts";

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
  /** Command buttons use the command name as the first segment of their custom ID. */
  readonly button?: (interaction: ButtonInteraction, runtime?: CommandRuntime) => Promise<void>;
  /**
   * Discord sends a separate interaction per keystroke for options with
   * `setAutocomplete(true)`. Return no choices on failure to preserve the typed text.
   */
  readonly autocomplete?: (
    interaction: AutocompleteInteraction,
    runtime?: CommandRuntime,
  ) => Promise<Result<void, KnownError>>;
}
