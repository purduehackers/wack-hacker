/** @fileoverview Purdue Hackers team scope and input fields for Vercel tools. */

import { z } from "zod";

export const VERCEL_TEAM_ID = "team_kOQWJUQYzGW4blWthdK71Y8A";
export const VERCEL_TEAM_SLUG = "purdue-hackers";
export const TEAM = { teamId: VERCEL_TEAM_ID, slug: VERCEL_TEAM_SLUG } as const;

export const epochMillis = z.int().min(0);
export const pageLimit = z.int().min(1);
