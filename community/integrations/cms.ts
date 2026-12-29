/**
 * @fileoverview File Discord photos by batch and link them to CMS events.
 * The bot can upload and delete its own media. Gallery edits require editor access.
 * Payload can report a hook failure after a commit, so verify failed event writes.
 */

import { upload } from "@vercel/blob/client";
import { Result } from "better-result";
import { json as jsonSchema, z } from "zod";

import { httpStatusOf, messageOf, Transient, UpstreamError } from "../../shared/core/errors.ts";
import { jsonCodec } from "../../shared/core/json.ts";
import { retryResult, upstreamRetry } from "../core/result/retry.ts";

const MEDIA = "media";
const EVENTS = "events";

/** Payload authenticates API keys against the named collection. */
const AUTH_COLLECTION = "service-accounts";
const CLIENT_UPLOAD_ROUTE = "/api/vercel-blob-client-upload-route";
const LIST_PAGE_SIZE = 100;
const LIST_PAGE_CAP = 20;
const EVENT_PAGE_CAP = 5;
const FETCH_TIMEOUT_MS = 15_000;

/** The bot can only delete media from these sources. */
export const MediaSource = {
  /** The weekly hack night photo thread. */
  HackNight: "hack-night",
  /** Any other `/image-drop` thread, filed against a CMS event. */
  Drop: "discord-drop",
} as const;

export type MediaSource = (typeof MediaSource)[keyof typeof MediaSource];

/** Group uploads by source and batch. */
export interface MediaBatch {
  /** Use the event slug for linked drops. */
  readonly batchId: string;
  readonly source: MediaSource;
}

export interface DropImage {
  readonly id: number | string;
  readonly filename: string;
  readonly url: string;
  readonly discordMessageId: string;
  readonly discordUserId: string;
  readonly uploadedAt: string;
}

/** The parts of an `events` document the bot needs to name and link one. */
export interface CmsEvent {
  readonly id: number | string;
  readonly slug: string;
  readonly name: string;
  readonly published?: boolean;
}

/** Keep optional autocomplete fields separate from the strict Redis drop schema. */
export interface CmsEventSummary extends CmsEvent {
  readonly start?: string;
}

export interface UploadImageInput {
  readonly batch: MediaBatch;
  readonly url: string;
  readonly alt: string;
  readonly discordMessageId: string;
  readonly discordUserId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly authorized: () => Promise<boolean>;
}

export type CmsError = Transient | UpstreamError;

const documentId = z.union([z.string(), z.number()]);

const mediaDocSchema = z.object({
  id: documentId,
  filename: z.string().optional(),
  url: z.string().optional(),
  discordMessageId: z.string().optional(),
  discordUserId: z.string().optional(),
  createdAt: z.string().optional(),
});
const mediaListSchema = z.object({
  docs: z.array(mediaDocSchema),
  totalPages: z.int().nonnegative(),
});
const mediaMutationSchema = z.object({ doc: mediaDocSchema });
const mediaDeleteSchema = z.object({ docs: z.array(mediaDocSchema) });

/** Preserve row IDs on PATCH. Payload returns either media IDs or populated media documents. */
const eventImageRowSchema = z.object({
  id: documentId.optional(),
  image: z
    .union([documentId, z.object({ id: documentId.optional() }).transform(({ id }) => id)])
    .optional(),
});
const eventDocSchema = z.object({
  id: documentId,
  slug: z.string().optional(),
  name: z.string().optional(),
  start: z.string().optional(),
  published: z.boolean().optional(),
  luma_url: jsonSchema().optional(),
  images: z.array(eventImageRowSchema).optional(),
});
const eventListSchema = z.object({
  docs: z.array(eventDocSchema),
  totalPages: z.int().nonnegative(),
});
const eventMutationSchema = z.object({ doc: eventDocSchema });

/** Separate from the strict event summary cached by autocomplete. */
const syncEventSchema = z.object({
  id: documentId,
  slug: z.string().nullish(),
  name: z.string().nullish(),
  published: z.boolean().optional(),
  eventType: z.string().nullish(),
  start: z.string().nullish(),
  // Skip legacy records without an end time during sync.
  end: z.string().nullish(),
  location_name: z.string().nullish(),
  description: jsonSchema().optional(),
});
const syncEventListSchema = z.object({
  docs: z.array(syncEventSchema),
  totalPages: z.int().nonnegative(),
});

export type CmsSyncEvent = z.output<typeof syncEventSchema>;

type MediaDoc = z.output<typeof mediaDocSchema>;
type EventDoc = z.output<typeof eventDocSchema>;
type DocumentId = z.output<typeof documentId>;

function project(doc: MediaDoc): DropImage {
  return {
    id: doc.id,
    filename: doc.filename ?? "",
    url: doc.url ?? "",
    discordMessageId: doc.discordMessageId ?? "",
    discordUserId: doc.discordUserId ?? "",
    uploadedAt: doc.createdAt ?? "",
  };
}

/** Postgres numbers and Mongo strings both reach us, sometimes for the same id. */
function sameId(left: DocumentId, right: DocumentId): boolean {
  return String(left) === String(right);
}

interface ImageRow {
  readonly id?: DocumentId;
  readonly image: DocumentId;
}

/** The rows of `events.images[]`, flattened to ids and stripped of empty ones. */
function imageRows(event: EventDoc): readonly ImageRow[] {
  const rows: ImageRow[] = [];
  for (const { id, image } of event.images ?? []) {
    if (image === undefined) continue;
    rows.push(id === undefined ? { image } : { id, image });
  }
  return rows;
}

/** Blob reports an existing pathname through its message. A previous upload can leave the bytes behind. */
function isBlobConflict(error: unknown): boolean {
  return error instanceof Error && error.message.includes("This blob already exists");
}

/** A truncated multipart body can make Payload reject a valid file. */
function isBodyLost(error: unknown): boolean {
  return (
    UpstreamError.is(error) &&
    error.status === 400 &&
    error.detail.includes("No files were uploaded")
  );
}

/** Match slugs from Payload's name converter. */
export function isEventSlug(value: string): boolean {
  return /^[a-z0-9][a-z0-9.-]*$/.test(value);
}

/** A service account can upload photos without permission to edit an event. */
export function isPermissionDenied(error: unknown): boolean {
  return UpstreamError.is(error) && (error.status === 401 || error.status === 403);
}

function toCmsError(operation: string) {
  return (cause: unknown): CmsError => {
    if (cause instanceof UpstreamError || cause instanceof Transient) return cause;
    const status = httpStatusOf(cause);
    const detail = messageOf(cause);
    return status !== undefined && status < 500
      ? new UpstreamError({ service: "payload-cms", status, detail })
      : new Transient({ operation, detail });
  };
}

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

export interface CmsDeps {
  readonly apiKey: string;
  readonly renew?: () => Promise<boolean>;
  readonly request?: RequestFn;
}

interface CmsContext {
  readonly apiKey: string;
  readonly renew: () => Promise<boolean>;
  readonly request: RequestFn;
}

const CMS_URL = "https://cms.purduehackers.com";
// Commands and photo events have distinct credentials checks but edit the same galleries.
const galleryWrites = new Map<string, Promise<void>>();

function collectionUrl(collection: string, query?: Readonly<Record<string, string>>): string {
  const suffix = query ? `?${new URLSearchParams(query).toString()}` : "";
  return `${CMS_URL}/api/${collection}${suffix}`;
}

function eventUrl(id: DocumentId): string {
  return `${CMS_URL}/api/${EVENTS}/${encodeURIComponent(String(id))}?depth=0`;
}

function authorization(apiKey: string): string {
  return `${AUTH_COLLECTION} API-Key ${apiKey}`;
}

function payloadError(status: number, detail: string): UpstreamError {
  return new UpstreamError({ service: "payload-cms", status, detail });
}

async function payloadRequest<S extends z.ZodType>(
  cms: CmsContext,
  operation: string,
  schema: S,
  url: string,
  init: RequestInit = {},
): Promise<Result<z.output<S>, CmsError>> {
  if (!cms.apiKey || (init.method && init.method !== "GET" && !(await cms.renew())))
    return Result.err(payloadError(403, "No current CMS writer"));
  const fetched = await Result.tryPromise({
    try: () => {
      const headers = new Headers(init.headers);
      headers.set("Authorization", authorization(cms.apiKey));
      return cms.request(url, {
        ...init,
        redirect: "error",
        headers,
        signal: init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    },
    catch: toCmsError(operation),
  });
  if (Result.isError(fetched)) return Result.err(fetched.error);
  const response = fetched.value;
  const body = await Result.tryPromise(() => response.text());
  if (!response.ok) {
    const detail = body.unwrapOr("").slice(0, 500) || response.statusText;
    return Result.err(payloadError(response.status, detail));
  }
  const parsed = jsonCodec(schema).safeParse(body.unwrapOr(""));
  if (!parsed.success) {
    return Result.err(payloadError(502, `invalid response: ${z.prettifyError(parsed.error)}`));
  }
  return Result.ok(parsed.data);
}

function batchWhere(batch: MediaBatch, discordMessageId?: string, filename?: string) {
  return {
    "where[source][equals]": batch.source,
    "where[batchId][equals]": batch.batchId,
    ...(discordMessageId !== undefined && { "where[discordMessageId][equals]": discordMessageId }),
    ...(filename !== undefined && { "where[filename][equals]": filename }),
  };
}

/** Payload replaces the whole gallery on PATCH. Serialize read-modify-write operations per event in this process. */
async function serialize<T>(
  key: string,
  operation: string,
  work: () => Promise<Result<T, CmsError>>,
): Promise<Result<T, CmsError>> {
  const previous = galleryWrites.get(key) ?? Promise.resolve();
  const result = Result.tryPromise({
    try: () => previous.then(work),
    catch: toCmsError(operation),
  });
  const settled = result.then(() => undefined);
  galleryWrites.set(key, settled);
  const outcome = await result;
  if (galleryWrites.get(key) === settled) galleryWrites.delete(key);
  return Result.flatten(outcome);
}

function listImages(
  cms: CmsContext,
  batch: MediaBatch,
): Promise<Result<readonly DropImage[], CmsError>> {
  return retryResult(async () => {
    const images: DropImage[] = [];
    for (let page = 1; page <= LIST_PAGE_CAP; page += 1) {
      const url = collectionUrl(MEDIA, {
        ...batchWhere(batch),
        limit: String(LIST_PAGE_SIZE),
        page: String(page),
        sort: "createdAt",
      });
      const found = await payloadRequest(cms, "list drop images", mediaListSchema, url);
      if (Result.isError(found)) return Result.err(found.error);
      for (const doc of found.value.docs) images.push(project(doc));
      if (page >= found.value.totalPages) return Result.ok(images);
    }
    console.warn(
      `listImages(${batch.batchId}) hit the ${LIST_PAGE_CAP}-page cap; truncated at ${images.length}`,
    );
    return Result.ok(images);
  }, upstreamRetry);
}

/** Send only metadata to Payload. The JSON file field tells the storage plugin to fetch the original bytes from Blob. */
function mediaRequest(input: UploadImageInput, pathname: string, contentType: string, blob: Blob) {
  const boundary = `----wackhacker${crypto.randomUUID()}`;
  const field = (name: string, value: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const body = new TextEncoder().encode(
    field(
      "_payload",
      JSON.stringify({
        alt: input.alt,
        source: input.batch.source,
        batchId: input.batch.batchId,
        discordMessageId: input.discordMessageId,
        discordUserId: input.discordUserId,
      }),
    ) +
      field(
        "file",
        JSON.stringify({
          clientUploadContext: { prefix: "" },
          collectionSlug: MEDIA,
          filename: pathname,
          mimeType: contentType,
          size: blob.size,
        }),
      ) +
      `--${boundary}--\r\n`,
  );

  return {
    method: "POST",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "content-length": String(body.byteLength),
    },
    body,
  };
}

/** Upload directly to Blob so phone photos can exceed the Vercel function body limit. */
async function uploadImage(
  cms: CmsContext,
  input: UploadImageInput,
): Promise<Result<DropImage, CmsError>> {
  const operation = "upload drop image";
  const url = URL.parse(input.url);
  if (
    url?.origin !== "https://cdn.discordapp.com" ||
    url.username ||
    url.password ||
    !/^\/attachments\/\d+\/\d+\/[^/]+$/u.test(url.pathname) ||
    /[/\\\r\n]/u.test(input.filename) ||
    !cms.apiKey
  )
    return Result.err(payloadError(400, "Invalid Discord attachment"));
  const fetched = await Result.tryPromise({
    try: () =>
      cms.request(input.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: "error" }),
    catch: toCmsError(operation),
  });
  if (Result.isError(fetched)) return Result.err(fetched.error);
  if (!fetched.value.ok) {
    return Result.err(
      new UpstreamError({
        service: "discord-cdn",
        status: fetched.value.status,
        detail: `could not fetch ${input.filename}`,
      }),
    );
  }
  const downloaded = await Result.tryPromise({
    try: () => fetched.value.blob(),
    catch: toCmsError(operation),
  });
  if (Result.isError(downloaded)) return Result.err(downloaded.error);
  const blob = downloaded.value;
  const contentType = blob.type || input.contentType;
  if (
    !/^image\/(?:png|jpeg|webp|gif|heic|avif)$/iu.test(contentType) ||
    !(await input.authorized()) ||
    !(await cms.renew())
  )
    return Result.err(payloadError(403, "Image cannot be archived"));
  const stored = await Result.tryPromise({
    try: () =>
      upload(input.filename, blob, {
        access: "public",
        contentType,
        clientPayload: MEDIA,
        handleUploadUrl: `${CMS_URL}${CLIENT_UPLOAD_ROUTE}`,
        headers: { Authorization: authorization(cms.apiKey) },
        multipart: true,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(stored) && !isBlobConflict(stored.error)) {
    return Result.err(toCmsError(operation)(stored.error));
  }
  const pathname = Result.isOk(stored) ? stored.value.pathname : input.filename;
  if (!(await input.authorized()))
    return Result.err(payloadError(403, "Upload no longer authorized"));
  const created = await payloadRequest(
    cms,
    operation,
    mediaMutationSchema,
    collectionUrl(MEDIA),
    mediaRequest(input, pathname, contentType, blob),
  );
  if (Result.isOk(created)) return Result.ok(project(created.value.doc));
  // A lost response can hide a committed media record. Do not repost the multipart body.
  if (!isBodyLost(created.error)) {
    const prior = await payloadRequest(
      cms,
      operation,
      mediaListSchema,
      collectionUrl(MEDIA, {
        ...batchWhere(input.batch, input.discordMessageId, pathname),
        limit: "2",
      }),
    );
    const docs = prior.unwrapOr({ docs: [], totalPages: 0 }).docs;
    const [doc] = docs;
    if (
      docs.length === 1 &&
      doc &&
      doc.filename === pathname &&
      doc.discordMessageId === input.discordMessageId &&
      doc.discordUserId === input.discordUserId
    )
      return Result.ok(project(doc));
    return Result.err(created.error);
  }
  return Result.err(
    new Transient({
      operation: "create media document",
      detail: "the CMS saw a request with no file; the body did not arrive intact",
    }),
  );
}

function hasImageForMessage(
  cms: CmsContext,
  batch: MediaBatch,
  discordMessageId: string,
  filename?: string,
): Promise<Result<boolean, CmsError>> {
  const url = collectionUrl(MEDIA, {
    ...batchWhere(batch, discordMessageId, filename),
    limit: "1",
  });
  return retryResult(async () => {
    const found = await payloadRequest(cms, "check drop image", mediaListSchema, url);
    return found.map(({ docs }) => docs.length > 0);
  }, upstreamRetry);
}

/** Delete only media for this message in the specified batch. */
async function deleteImagesForMessage(
  cms: CmsContext,
  batch: MediaBatch,
  discordMessageId: string,
): Promise<Result<readonly DropImage[], CmsError>> {
  const url = collectionUrl(MEDIA, batchWhere(batch, discordMessageId));
  const deleted = await payloadRequest(cms, "delete drop images", mediaDeleteSchema, url, {
    method: "DELETE",
  });
  return deleted.map(({ docs }) => docs.map(project));
}

/** Skip events without a filing slug and honor Discord's autocomplete deadline. */
function listEvents(
  cms: CmsContext,
  signal: AbortSignal,
): Promise<Result<readonly CmsEventSummary[], CmsError>> {
  return retryResult(
    async () => {
      const events: CmsEventSummary[] = [];
      for (let page = 1; page <= EVENT_PAGE_CAP; page += 1) {
        const url = collectionUrl(EVENTS, {
          limit: String(LIST_PAGE_SIZE),
          page: String(page),
          depth: "0",
          sort: "-start",
        });
        const found = await payloadRequest(cms, "list CMS events", eventListSchema, url, {
          signal,
        });
        if (Result.isError(found)) return Result.err(found.error);
        for (const doc of found.value.docs) {
          if (doc.slug === undefined) continue;
          events.push({
            id: doc.id,
            slug: doc.slug,
            name: doc.name ?? doc.slug,
            ...(doc.start !== undefined && { start: doc.start }),
            ...(doc.published !== undefined && { published: doc.published }),
          });
        }
        if (page >= found.value.totalPages) break;
      }
      return Result.ok(events);
    },
    { ...upstreamRetry, signal },
  );
}

function findEventBySlug(
  cms: CmsContext,
  slug: string,
): Promise<Result<CmsEvent | undefined, CmsError>> {
  const url = collectionUrl(EVENTS, {
    "where[slug][equals]": slug,
    limit: "1",
    depth: "0",
  });
  return retryResult<CmsEvent | undefined, CmsError>(async () => {
    const found = await payloadRequest(cms, "find CMS event", eventListSchema, url);
    if (Result.isError(found)) return Result.err(found.error);
    const doc = found.value.docs[0];
    if (!doc || doc.slug !== slug) return Result.ok(undefined);
    return Result.ok({
      id: doc.id,
      slug: doc.slug,
      name: doc.name ?? slug,
      ...(doc.published !== undefined && { published: doc.published }),
    });
  }, upstreamRetry);
}

/** Filter before pagination so archived events cannot crowd out upcoming ones. */
function listUpcomingEvents(
  cms: CmsContext,
  after: Date,
): Promise<Result<readonly CmsSyncEvent[], CmsError>> {
  const operation = "list upcoming CMS events";
  return retryResult(async () => {
    const events: CmsSyncEvent[] = [];
    const since = Result.try({ try: () => after.toISOString(), catch: toCmsError(operation) });
    if (Result.isError(since)) return Result.err(since.error);
    for (let page = 1; page <= EVENT_PAGE_CAP; page += 1) {
      const url = collectionUrl(EVENTS, {
        "where[start][greater_than]": since.value,
        limit: String(LIST_PAGE_SIZE),
        page: String(page),
        depth: "0",
        sort: "start",
      });
      const found = await payloadRequest(cms, operation, syncEventListSchema, url);
      if (Result.isError(found)) return Result.err(found.error);
      events.push(...found.value.docs);
      if (page >= found.value.totalPages) return Result.ok(events);
    }
    return Result.err(
      payloadError(502, `upcoming events exceeded the ${EVENT_PAGE_CAP}-page limit`),
    );
  }, upstreamRetry);
}

async function readEvent(cms: CmsContext, eventId: DocumentId, operation: string) {
  const read = await payloadRequest(cms, operation, eventDocSchema, eventUrl(eventId));
  if (Result.isOk(read) && !sameId(read.value.id, eventId))
    return Result.err(payloadError(502, "CMS returned another event"));
  return read;
}

async function patchEvent(
  cms: CmsContext,
  eventId: DocumentId,
  operation: string,
  patch:
    | { readonly published: true; readonly slug: CmsSyncEvent["slug"] }
    | { readonly images: readonly ImageRow[] },
) {
  const written = await payloadRequest(cms, operation, eventMutationSchema, eventUrl(eventId), {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (Result.isOk(written) && !sameId(written.value.doc.id, eventId))
    return Result.err(payloadError(502, "CMS acknowledged another event"));
  return written;
}

async function publishEvent(cms: CmsContext, event: CmsSyncEvent): Promise<Result<void, CmsError>> {
  // Send the current slug to prevent Payload from regenerating it.
  const written = await patchEvent(cms, event.id, "publish CMS event", {
    published: true,
    slug: event.slug,
  });
  if (Result.isOk(written) && written.value.doc.published) return Result.ok(undefined);
  const observed = await readEvent(cms, event.id, "re-read CMS event");
  if (Result.isOk(observed) && observed.value.published) return Result.ok(undefined);
  return Result.err(
    Result.isError(written) ? written.error : payloadError(502, "Unconfirmed event publication"),
  );
}

const lumaLink = z.url({
  protocol: /^https?$/u,
  hostname: /(?:^|\.)(?:luma\.com|lu\.ma)$/u,
  normalize: true,
});

/** Accept RSVP links only from Luma and its subdomains. */
export function lumaUrl(value: string): string | undefined {
  return lumaLink.safeParse(value.trim()).data;
}

function getEventLumaUrl(
  cms: CmsContext,
  eventId: DocumentId,
): Promise<Result<string | undefined, CmsError>> {
  return retryResult(async () => {
    const event = await readEvent(cms, eventId, "read CMS event Luma URL");
    return event.map((doc) => lumaLink.safeParse(doc.luma_url).data);
  }, upstreamRetry);
}

type GalleryAction = "attach" | "detach";

function containsImage(rows: readonly ImageRow[], id: DocumentId) {
  return rows.some((entry) => sameId(entry.image, id));
}

/** Serialize gallery edits. Reconcile ambiguous outcomes by reading without repeating the PATCH. */
async function changeGallery(
  cms: CmsContext,
  eventId: DocumentId,
  mediaIds: readonly DocumentId[],
  action: GalleryAction,
  authorized?: () => Promise<boolean>,
): Promise<Result<number, CmsError>> {
  const operation =
    action === "attach" ? "attach images to CMS event" : "detach images from CMS event";
  return serialize<number>(String(eventId), operation, async () => {
    const current = await retryResult(() => readEvent(cms, eventId, operation), upstreamRetry);
    if (Result.isError(current)) return Result.err(current.error);
    const rows = imageRows(current.value);
    const images =
      action === "attach"
        ? [
            ...rows,
            ...mediaIds.filter((id) => !containsImage(rows, id)).map((id) => ({ image: id })),
          ]
        : rows.filter((entry) => !mediaIds.some((id) => sameId(entry.image, id)));
    const changed = Math.abs(rows.length - images.length);
    if (!changed) return Result.ok(0);
    if (authorized && !(await authorized()))
      return Result.err(payloadError(403, "Gallery update no longer authorized"));
    const updated = await patchEvent(cms, eventId, operation, { images });
    const confirms = (doc: EventDoc) => {
      const present = imageRows(doc);
      return mediaIds.every((id) => containsImage(present, id) === (action === "attach"));
    };
    if (Result.isOk(updated) && confirms(updated.value.doc)) return Result.ok(changed);
    // A failing afterChange hook can hide a successful gallery update.
    const observed = await readEvent(cms, eventId, "re-read CMS event");
    if (Result.isOk(observed) && confirms(observed.value)) return Result.ok(changed);
    return Result.err(
      Result.isError(updated) ? updated.error : payloadError(502, "Unconfirmed gallery edit"),
    );
  });
}

/** Each client uses its own renewal check before modifying a gallery. */
export function createCmsClient(deps: CmsDeps) {
  const cms: CmsContext = {
    apiKey: deps.apiKey,
    renew: deps.renew ?? (async () => false),
    request: deps.request ?? fetch,
  };
  return {
    listImages: (batch: MediaBatch) => listImages(cms, batch),
    uploadImage: (input: UploadImageInput) => uploadImage(cms, input),
    hasImageForMessage: (batch: MediaBatch, discordMessageId: string, filename?: string) =>
      hasImageForMessage(cms, batch, discordMessageId, filename),
    deleteImagesForMessage: (batch: MediaBatch, discordMessageId: string) =>
      deleteImagesForMessage(cms, batch, discordMessageId),
    findEventBySlug: (slug: string) => findEventBySlug(cms, slug),
    getEventLumaUrl: (eventId: DocumentId) => getEventLumaUrl(cms, eventId),
    listEvents: (signal: AbortSignal) => listEvents(cms, signal),
    listUpcomingEvents: (after: Date) => listUpcomingEvents(cms, after),
    publishEvent: (event: CmsSyncEvent) => publishEvent(cms, event),
    attachImages: (
      eventId: DocumentId,
      mediaIds: readonly DocumentId[],
      authorized?: () => Promise<boolean>,
    ) => changeGallery(cms, eventId, mediaIds, "attach", authorized),
    detachImages: (eventId: DocumentId, removedIds: readonly DocumentId[]) =>
      changeGallery(cms, eventId, removedIds, "detach"),
  };
}

export type CmsClient = ReturnType<typeof createCmsClient>;

/** Rank photographers by the number of archived images. */
export function rankPhotographers(
  images: readonly DropImage[],
): readonly { readonly userId: string; readonly count: number }[] {
  const counts = new Map<string, number>();
  for (const photo of images) {
    if (photo.discordUserId === "") continue;
    counts.set(photo.discordUserId, (counts.get(photo.discordUserId) ?? 0) + 1);
  }

  return [...counts]
    .map(([userId, count]) => ({ userId, count }))
    .sort((a, b) => b.count - a.count);
}
