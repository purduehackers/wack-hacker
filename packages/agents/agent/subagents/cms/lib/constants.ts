/**
 * @fileoverview CMS tools share collection input fields.
 * Update tools make these fields optional so an omitted field keeps its current value.
 */
import { z } from "zod";

import { documentId } from "./documents.ts";

/** All collection lists accept the same pagination options. */
export const paginationInputShape = {
  limit: z
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Max documents to return per page (default 25, max 100)"),
  page: z.int().min(1).optional().describe("1-indexed page number (default 1)"),
  sort: z
    .string()
    .optional()
    .describe('Field to sort by. Prefix with "-" for descending (e.g. "-createdAt")'),
};

/** Payload accepts UTC, numeric offsets and local time. */
export const cmsDatetime = z.iso.datetime({ offset: true, local: true });

/** Keep these values in sync with the CMS roles in `src/collections/auth-utils.ts`. */
export const cmsRole = z.enum([
  "admin",
  "editor",
  "viewer",
  "hack_night_dashboard",
  "events_website",
  "wack_hacker",
]);

/** Events require an explicit end time. */
export const eventFields = {
  name: z.string(),
  start: cmsDatetime.describe("ISO 8601 datetime for event start"),
  end: cmsDatetime.describe("Required ISO 8601 datetime for event end; never infer or estimate"),
  event_type: z.string().optional().describe("Event type (default 'hack-night')"),
  location_name: z.string().optional(),
  location_url: z.url().optional(),
  description: z.string().describe("Plain text description"),
  published: z.boolean().optional(),
};

/** Each RSVP links one email address to one event. */
export const rsvpFields = {
  event_id: documentId,
  email: z.email(),
  name: z.string(),
  unsubscribed: z.boolean().optional(),
};

/** Email drafts belong to a single event. */
export const emailFields = {
  event_id: documentId,
  subject: z.string(),
  body: z.string().describe("Plain-text or HTML email body"),
};

/** Host identity includes both a display name and a Discord ID. */
export const sessionFields = {
  title: z.string(),
  date: cmsDatetime.describe("ISO 8601 datetime"),
  host_preferred_name: z.string(),
  host_discord_id: z.string(),
  description: z.string(),
  published: z.boolean().optional(),
};

/** Microgrant listings use the ID of an existing image. */
export const ugrantFields = {
  name: z.string(),
  author: z.string(),
  description: z.string(),
  image_id: documentId,
  author_url: z.url().optional(),
  project_url: z.url().optional(),
  visible: z.boolean().optional(),
};

/** Shelter projects track the last owner and division. */
export const shelterProjectFields = {
  name: z.string(),
  last_division: z.string(),
  last_owner: z.string(),
  description: z.string(),
  image_id: documentId,
  visible: z.boolean().optional(),
};

/** Only account creation accepts an initial password. */
export const userFields = {
  email: z.email(),
  password: z.string().min(8).describe("Initial password (user can change it after login)"),
  roles: z.array(cmsRole).min(1),
};

/** Revocation disables access without removing the service account. */
export const serviceAccountFields = {
  name: z.string(),
  roles: z.array(cmsRole).min(1),
  revoked: z.boolean().optional(),
};
