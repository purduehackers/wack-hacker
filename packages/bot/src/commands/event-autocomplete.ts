/**
 * Both /image-drop and /hack-night suggest slugs from the same CMS event directory.
 * Discord offers autocomplete to everyone who sees the command, including people who cannot run it.
 */

import { UserRole, roleAtLeast } from "@repo/shared/discord";
import { messageOf, Transient } from "@repo/shared/errors";
import { Result } from "@repo/shared/result";
import type { AutocompleteInteraction } from "discord.js";

import { describeEvent } from "../integrations/event-directory.ts";
import type { EventDirectory } from "../integrations/event-directory.ts";
import { roleOf } from "../utils/roles.ts";

/** The option this fills. Both commands name it the same thing on purpose. */
export const EVENT_OPTION = "event";

/** Return no suggestions to non-organizers so the picker never discloses draft events. */
export function eventAutocomplete(directory: EventDirectory) {
  return async (interaction: AutocompleteInteraction): Promise<Result<void, Transient>> =>
    Result.tryPromise({
      try: async () => {
        const focused = interaction.options.getFocused(true);
        if (
          focused.name !== EVENT_OPTION ||
          !roleAtLeast(roleOf(interaction), UserRole.Organizer)
        ) {
          await interaction.respond([]);
          return undefined;
        }

        const suggestions = await directory.suggest(focused.value);
        await interaction.respond(
          suggestions.map((event) => ({ name: describeEvent(event), value: event.slug })),
        );
        return undefined;
      },
      catch: (cause) =>
        new Transient({ operation: "suggest CMS events", detail: messageOf(cause) }),
    });
}
