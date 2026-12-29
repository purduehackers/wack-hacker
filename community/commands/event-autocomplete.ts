/**
 * Both /image-drop and /hack-night suggest slugs from the same CMS event directory.
 * Discord offers autocomplete to everyone who sees the command, including people who cannot run it.
 */

import type { AutocompleteInteraction } from "discord.js";

import { DISCORD_GUILD_ID, UserRole, roleAtLeast } from "../../shared/core/discord/index.ts";
import { messageOf, Transient } from "../../shared/core/errors.ts";
import { Result } from "../../shared/core/result/index.ts";
import type { CommandRuntime } from "../framework/commands.ts";
import { isEventSlug } from "../integrations/cms.ts";
import { describeEvent } from "../integrations/event-directory.ts";
import type { EventDirectory } from "../integrations/event-directory.ts";
import { roleOf } from "../utils/roles.ts";

/** The option this fills. Both commands name it the same thing on purpose. */
export const EVENT_OPTION = "event";

/** Only suggest public events the requester could select. */
export function eventAutocomplete(directory: EventDirectory) {
  return async (
    interaction: AutocompleteInteraction,
    runtime?: CommandRuntime,
  ): Promise<Result<void, Transient>> =>
    Result.tryPromise({
      try: async () => {
        if (!runtime || !(await runtime.renew())) return undefined;
        const focused = interaction.options.getFocused(true);
        if (
          interaction.guildId !== DISCORD_GUILD_ID ||
          focused.name !== EVENT_OPTION ||
          !roleAtLeast(roleOf(interaction), UserRole.Organizer)
        ) {
          await interaction.respond([]);
          return undefined;
        }

        const suggestions = await directory.suggest(focused.value);
        if (!(await runtime.renew())) return undefined;
        await interaction.respond(
          suggestions
            .filter(
              (event) => event.published && event.slug.length <= 100 && isEventSlug(event.slug),
            )
            .map((event) => ({ name: describeEvent(event), value: event.slug })),
        );
        return undefined;
      },
      catch: (cause) =>
        new Transient({ operation: "suggest CMS events", detail: messageOf(cause) }),
    });
}
