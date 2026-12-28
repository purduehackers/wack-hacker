/**
 * @fileoverview
 * Validate the fields that each Figma tool uses. Keep full JSON for node trees and variable maps.
 * Only the public webhook fields can reach tool output. Figma also sends the private passcode.
 */

import type {
  DevResource,
  GetProjectFilesResponse,
  Project,
  PublishedComponent,
  PublishedStyle,
  WebhookV2,
} from "@figma/rest-api-spec";
import { json, z } from "zod";

import { webhookEventSchema } from "./constants.ts";

/** Keep file links consistent across search results and direct lookups. */
export function figmaFileUrl(fileKey: string): string {
  return `https://www.figma.com/file/${fileKey}`;
}

const project = z.object({ id: z.string(), name: z.string() }) satisfies z.ZodType<Project>;
export const projects = z.object({ projects: z.array(project) });
const file = z.object({
  key: z.string(),
  name: z.string(),
  last_modified: z.string(),
  thumbnail_url: z.string().exactOptional(),
}) satisfies z.ZodType<GetProjectFilesResponse["files"][number]>;
export const projectFiles = z.object({ files: z.array(file) });
export const fileDetails = z.object({
  name: z.string(),
  lastModified: z.string(),
  version: z.string(),
  document: json(),
  editorType: z.string(),
});

/** Include the project name when searching across projects. */
export function summarizeFile(entry: z.output<typeof file>, projectName?: string) {
  const { key, name, last_modified, thumbnail_url } = entry;
  const summary = { key, name, lastModified: last_modified, url: figmaFileUrl(key) };
  const details =
    thumbnail_url === undefined ? summary : { ...summary, thumbnailUrl: thumbnail_url };
  return projectName ? { ...details, projectName } : details;
}

const published = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string(),
  file_key: z.string(),
  node_id: z.string(),
  thumbnail_url: z.string().exactOptional(),
  created_at: z.string(),
  updated_at: z.string(),
}) satisfies z.ZodType<Omit<PublishedComponent, "user" | "containing_frame">>;

function summarizeComponent(entry: z.output<typeof published>) {
  const summary = {
    key: entry.key,
    name: entry.name,
    description: entry.description,
    fileKey: entry.file_key,
    nodeId: entry.node_id,
    createdAt: entry.created_at,
    updatedAt: entry.updated_at,
  };
  return entry.thumbnail_url === undefined
    ? summary
    : { ...summary, thumbnailUrl: entry.thumbnail_url };
}

const component = published.transform(summarizeComponent);
const publishedStyle = published.extend({
  style_type: z.enum(["FILL", "TEXT", "EFFECT", "GRID"]),
}) satisfies z.ZodType<Omit<PublishedStyle, "user" | "sort_position">>;
const style = publishedStyle.transform((entry) => ({
  ...summarizeComponent(entry),
  styleType: entry.style_type,
}));
const cursor = z.object({ before: z.number().optional(), after: z.number().optional() }).optional();
export const componentDetails = z.object({ meta: component });
export const styleDetails = z.object({ meta: style });
export const fileComponents = z.object({ meta: z.object({ components: z.array(component) }) });
export const fileStyles = z.object({ meta: z.object({ styles: z.array(style) }) });
export const teamComponents = z.object({ meta: fileComponents.shape.meta.extend({ cursor }) });
export const teamStyles = z.object({ meta: fileStyles.shape.meta.extend({ cursor }) });
export const teamComponentSets = z.object({
  meta: z.object({ component_sets: z.array(component), cursor }),
});

const webhook = z.object({
  id: z.string(),
  event_type: webhookEventSchema,
  context: z.string(),
  context_id: z.string(),
  endpoint: z.string(),
  status: z.enum(["ACTIVE", "PAUSED"]),
  description: z.string().nullable(),
}) satisfies z.ZodType<Omit<WebhookV2, "team_id" | "plan_api_id" | "client_id" | "passcode">>;
export const webhookDetails = webhook.transform(
  ({ id, event_type, context, context_id, endpoint, status, description }) => ({
    id,
    eventType: event_type,
    context,
    contextId: context_id,
    endpoint,
    status,
    description,
  }),
);
export const webhooks = z.object({ webhooks: z.array(webhookDetails) });

export const variablesResponse = z.object({
  meta: z.looseObject({
    variables: z.record(z.string(), json()),
    variableCollections: z.record(z.string(), json()),
  }),
});
export const devResource = z.object({
  id: z.string(),
  name: z.string(),
  file_key: z.string(),
  node_id: z.string(),
  url: z.string(),
}) satisfies z.ZodType<DevResource>;
