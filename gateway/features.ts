import { Result } from "better-result";
import { z } from "zod";

const mode = z.enum(["off", "shadow", "live"]);
const switches = z.strictObject({
  inline: mode,
  threading: mode,
  context: mode,
  followups: mode,
  milestones: mode,
  social: mode,
  grouping: mode,
});
const channel = z.string().regex(/^[1-9]\d{16,19}$/u);
export const features = z
  .string()
  .transform((raw) => {
    const parsed = Result.try((): unknown => JSON.parse(raw));
    return Result.isOk(parsed) ? parsed.value : raw;
  })
  .pipe(z.record(channel, z.union([mode, switches.partial()])));

/** The pilot allowlist still applies before any channel switch can take effect. */
export function modes(config: z.output<typeof features> | undefined, parent: string) {
  const value = config?.[parent] ?? "live";
  const uniform = value === "live" || value === "off" || value === "shadow";
  const setting = uniform ? value : "live";
  const overrides = uniform ? {} : value;
  return {
    inline: overrides.inline ?? setting,
    threading: overrides.threading ?? setting,
    context: overrides.context ?? setting,
    followups: overrides.followups ?? setting,
    milestones: overrides.milestones ?? setting,
    social: overrides.social ?? setting,
    grouping: overrides.grouping ?? setting,
  };
}
