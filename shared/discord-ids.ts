/** @fileoverview Discord snowflakes and comma-separated allowlists. */
import { z } from "zod";

export const discordId = z
  .string()
  .regex(/^[1-9]\d{16,19}$/u)
  .refine((id) => id.length < 20 || id <= "18446744073709551615");

export const channelIds = z
  .string()
  .transform((value) =>
    value
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  )
  .pipe(z.array(discordId));
