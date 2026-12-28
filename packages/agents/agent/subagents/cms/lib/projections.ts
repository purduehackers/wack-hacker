/**
 * @fileoverview CMS tools translate Payload documents into stable tool responses.
 * Each collection exposes a fixed set of fields, even if the service adds new ones.
 */
import {
  CMS_WEB_ORIGIN,
  type DocumentId,
  type PayloadCollection,
  type PayloadDocument,
  relationship,
} from "./documents.ts";

/** Give organizers a direct link to the source document. */
function cmsAdminUrl(slug: PayloadCollection, id: DocumentId): string {
  return `${CMS_WEB_ORIGIN}/admin/collections/${slug}/${id}`;
}

/** Keep publication and email delivery status separate in the event summary. */
export function projectEvent(e: PayloadDocument<"events">) {
  return {
    id: e.id,
    name: e.name,
    published: e.published,
    event_type: e.eventType,
    start: e.start,
    end: e.end,
    location_name: e.location_name,
    location_url: e.location_url,
    send: e.send,
    sent_at: e.sentAt,
    stats: e.stats,
    created_at: e.createdAt,
    updated_at: e.updatedAt,
    href: e.id === undefined ? undefined : cmsAdminUrl("events", e.id),
  };
}

/** Expose the event ID even when Payload embeds the event document. */
export function projectRsvp(r: PayloadDocument<"rsvps">) {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    event_id: relationship(r.event).id,
    unsubscribed: r.unsubscribed,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
    href: r.id === undefined ? undefined : cmsAdminUrl("rsvps", r.id),
  };
}

/** Keep the send request flag and delivery timestamp available for email audits. */
export function projectEmail(e: PayloadDocument<"emails">) {
  return {
    id: e.id,
    event_id: relationship(e.event).id,
    subject: e.subject,
    body: e.body,
    send: e.send,
    sent_at: e.sentAt,
    created_at: e.createdAt,
    updated_at: e.updatedAt,
    href: e.id === undefined ? undefined : cmsAdminUrl("emails", e.id),
  };
}

/** Omit images and rich text so a list of sessions fits in the tool response. */
export function projectSession(s: PayloadDocument<"hack-night-sessions">) {
  return {
    id: s.id,
    title: s.title,
    date: s.date,
    published: s.published,
    host: s.host,
    created_at: s.createdAt,
    updated_at: s.updatedAt,
    href: s.id === undefined ? undefined : cmsAdminUrl("hack-night-sessions", s.id),
  };
}

/** Retain the Discord message and batch IDs so organizers can trace each upload. */
export function projectMedia(m: PayloadDocument<"media">) {
  return {
    id: m.id,
    alt: m.alt,
    url: m.url,
    thumbnail_url: m.thumbnailURL,
    filename: m.filename,
    mime_type: m.mimeType,
    filesize: m.filesize,
    width: m.width,
    height: m.height,
    batch_id: m.batchId,
    discord_message_id: m.discordMessageId,
    discord_user_id: m.discordUserId,
    source: m.source,
    created_at: m.createdAt,
    updated_at: m.updatedAt,
    href: m.id === undefined ? undefined : cmsAdminUrl("media", m.id),
  };
}

/** Include the image URL when Payload returns the full image document. */
export function projectUgrant(u: PayloadDocument<"ugrants">) {
  const image = relationship(u.image);
  return {
    id: u.id,
    visible: u.visible,
    name: u.name,
    author: u.author,
    description: u.description,
    image_id: image.id,
    image_url: image.url,
    author_url: u.authorUrl,
    project_url: u.projectUrl,
    created_at: u.createdAt,
    updated_at: u.updatedAt,
    href: u.id === undefined ? undefined : cmsAdminUrl("ugrants", u.id),
  };
}

/** Preserve the project’s previous owner and division for the shelter wall. */
export function projectShelter(s: PayloadDocument<"shelter-projects">) {
  const image = relationship(s.image);
  return {
    id: s.id,
    visible: s.visible,
    name: s.name,
    last_division: s.last_division,
    last_owner: s.last_owner,
    description: s.description,
    image_id: image.id,
    image_url: image.url,
    created_at: s.createdAt,
    updated_at: s.updatedAt,
    href: s.id === undefined ? undefined : cmsAdminUrl("shelter-projects", s.id),
  };
}

/** Limit account output to identity, roles, timestamps and the admin link. */
export function projectUser(u: PayloadDocument<"users">) {
  return {
    id: u.id,
    email: u.email,
    roles: u.roles,
    created_at: u.createdAt,
    updated_at: u.updatedAt,
    href: u.id === undefined ? undefined : cmsAdminUrl("users", u.id),
  };
}

/** Omit credentials from service account summaries. */
export function projectServiceAccount(s: PayloadDocument<"service-accounts">) {
  return {
    id: s.id,
    name: s.name,
    revoked: s.revoked,
    roles: s.roles,
    created_at: s.createdAt,
    updated_at: s.updatedAt,
    href: s.id === undefined ? undefined : cmsAdminUrl("service-accounts", s.id),
  };
}
