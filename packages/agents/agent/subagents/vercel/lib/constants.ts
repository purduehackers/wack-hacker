/** @fileoverview Purdue Hackers team scope and input fields for Vercel tools. */
import { z } from "zod";

export const VERCEL_TEAM_ID = "team_kOQWJUQYzGW4blWthdK71Y8A";
export const VERCEL_TEAM_SLUG = "purdue-hackers";
export const TEAM = { teamId: VERCEL_TEAM_ID, slug: VERCEL_TEAM_SLUG } as const;

export const epochMillis = z.int().min(0);
export const pageLimit = z.int().min(1);
export const isoTimestamp = z.iso.datetime({ offset: true });

/** The DNS and registrar APIs take integers as strings. */
export const numericString = z.string().regex(z.regexes.integer);

export const ENV_TARGETS = ["production", "preview", "development"] as const;
export const ENV_TYPES = ["system", "encrypted", "plain", "sensitive"] as const;
