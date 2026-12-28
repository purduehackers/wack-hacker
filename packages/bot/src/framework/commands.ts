/**
 * The gateway delivers slash commands as discord.js interactions.
 * Handlers return a Result so the dispatcher can report failures and
 * send a private reply even after a handler defers the interaction.
 */

import type { KnownError } from "@repo/shared/errors";
import type { Result } from "better-result";
import type {
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
} from "discord.js";

export interface SlashCommand {
  readonly builder: SlashCommandBuilder;
  readonly execute: (interaction: ChatInputCommandInteraction) => Promise<Result<void, KnownError>>;
  /** Command buttons use the command name as the first segment of their custom ID. */
  readonly button?: (interaction: ButtonInteraction) => Promise<void>;
  /**
   * Discord sends a separate interaction per keystroke for options with
   * `setAutocomplete(true)`. Return no choices on failure to preserve the typed text.
   */
  readonly autocomplete?: (
    interaction: AutocompleteInteraction,
  ) => Promise<Result<void, KnownError>>;
}
