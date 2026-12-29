/** @fileoverview A room can accept commands while automatic event handling stays silent. */
import { Result } from "better-result";
import { z } from "zod";

import { discordId } from "../shared/discord-ids.ts";

const mode = z.enum(["off", "shadow", "live"]);
const switches = z.strictObject({ commands: mode, events: mode, threading: mode }).partial();

export const json = z.string().transform((raw) => {
  const parsed = Result.try((): unknown => JSON.parse(raw));
  return Result.isOk(parsed) ? parsed.value : raw;
});

export const features = json.pipe(z.record(discordId, z.union([mode, switches])));

/** Handlers still check room access for every live feature. */
export function modes(config: z.output<typeof features> | undefined, parent: string) {
  const value = config?.[parent] ?? "live";
  if (value === "live" || value === "off" || value === "shadow")
    return { commands: value, events: value, threading: value };
  return {
    commands: value.commands ?? "live",
    events: value.events ?? "live",
    threading: value.threading ?? "live",
  };
}
