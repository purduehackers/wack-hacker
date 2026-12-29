/** @fileoverview Build CMS document queries and typed updates. */
import { z } from "zod";

/**
 * @fileoverview Validate each collection before a tool reads its fields.
 * Payload can send relationships as IDs or populated documents.
 */
import { wireNull } from "../../../../../../shared/core/json.ts";

export const CMS_WEB_ORIGIN = "https://cms.purduehackers.com";

/** Payload supports numeric IDs on Postgres and string IDs on Mongo. */
export const documentId = z.union([z.string(), z.number()]);

export type DocumentId = z.output<typeof documentId>;

const baseFields = {
  id: documentId.optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
};
const linkedEvent = z.union([documentId, z.object({ id: documentId.optional() })]).optional();
const imageRef = z.object({ id: documentId.optional(), url: z.string().optional() });
const linkedImage = z.union([documentId, imageRef]).optional();

const eventSchema = z.object({
  ...baseFields,
  name: z.string().optional(),
  published: z.boolean().optional(),
  eventType: z.string().optional(),
  start: z.string().optional(),
  end: z.string().optional(),
  location_name: z.string().optional(),
  location_url: z.string().optional(),
  send: z.boolean().optional(),
  sentAt: z.string().optional(),
  stats: z
    .array(z.object({ data: z.string().optional(), label: z.string().optional() }))
    .optional(),
});
const rsvpSchema = z.object({
  ...baseFields,
  email: z.string().optional(),
  name: z.string().optional(),
  event: linkedEvent,
  unsubscribed: z.boolean().optional(),
});
const emailSchema = z.object({
  ...baseFields,
  event: linkedEvent,
  subject: z.string().optional(),
  body: z.string().optional(),
  send: z.boolean().optional(),
  sentAt: z.string().optional(),
});
const hackNightSessionSchema = z.object({
  ...baseFields,
  title: z.string().optional(),
  date: z.string().optional(),
  published: z.boolean().optional(),
  host: z
    .object({ preferred_name: z.string().optional(), discord_id: z.string().optional() })
    .optional(),
});
const mediaSchema = z.object({
  ...baseFields,
  alt: z.string().optional(),
  url: z.string().optional(),
  thumbnailURL: z.string().optional(),
  filename: z.string().optional(),
  mimeType: z.string().optional(),
  filesize: z.number().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  batchId: z.string().optional(),
  discordMessageId: z.string().optional(),
  discordUserId: z.string().optional(),
  source: z.string().optional(),
});
const ugrantSchema = z.object({
  ...baseFields,
  visible: z.boolean().optional(),
  name: z.string().optional(),
  author: z.string().optional(),
  description: z.string().optional(),
  image: linkedImage,
  authorUrl: z.string().optional(),
  projectUrl: z.string().optional(),
});
const shelterProjectSchema = z.object({
  ...baseFields,
  visible: z.boolean().optional(),
  name: z.string().optional(),
  last_division: z.string().optional(),
  last_owner: z.string().optional(),
  description: z.string().optional(),
  image: linkedImage,
});
const userSchema = z.object({
  ...baseFields,
  email: z.string().optional(),
  roles: z.array(z.string()).optional(),
});
const serviceAccountSchema = z.object({
  ...baseFields,
  name: z.string().optional(),
  revoked: z.boolean().optional(),
  roles: z.array(z.string()).optional(),
});

const payloadDocumentSchemas = {
  events: eventSchema,
  rsvps: rsvpSchema,
  emails: emailSchema,
  "hack-night-sessions": hackNightSessionSchema,
  media: mediaSchema,
  ugrants: ugrantSchema,
  "shelter-projects": shelterProjectSchema,
  users: userSchema,
  "service-accounts": serviceAccountSchema,
} as const;

export type PayloadCollection = keyof typeof payloadDocumentSchemas;
export type PayloadDocument<C extends PayloadCollection> = z.output<
  (typeof payloadDocumentSchemas)[C]
>;
export const payloadPaginationSchema = z.object({
  totalDocs: z.int().nonnegative(),
  totalPages: z.int().nonnegative(),
  page: z.int().positive().nullable(),
});

/**
 * A Payload relationship arrives either as a bare id or as the populated document,
 * depending on the collection's `depth`. Both shapes project to the same pair.
 */
const relationshipSchema = z.union([
  imageRef,
  documentId.transform((id) => ({ id, url: undefined })),
]);

/** Read `{ id, url }` off a relationship field without caring which shape came back. */
export function relationship(value: z.output<typeof linkedImage>): {
  id?: DocumentId | undefined;
  url?: string | undefined;
} {
  return relationshipSchema.safeParse(value).data ?? {};
}

/** Lexical requires explicit null directions for nodes that inherit text direction. */
export function richTextParagraph(text: string) {
  return {
    root: {
      type: "root",
      format: "",
      indent: 0,
      version: 1,
      direction: wireNull,
      children: [
        {
          type: "paragraph",
          format: "",
          indent: 0,
          version: 1,
          direction: wireNull,
          children: [
            { type: "text", text, format: 0, detail: 0, mode: "normal", style: "", version: 1 },
          ],
        },
      ],
    },
  };
}

/** Keep the collection name tied to its response type for both reads and writes. */
export function documentSchema<C extends PayloadCollection>(
  collection: C,
): (typeof payloadDocumentSchemas)[C] {
  return payloadDocumentSchemas[collection];
}
