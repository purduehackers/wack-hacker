import type { WebhookV2Event } from "@figma/rest-api-spec";
import { z } from "zod";

export const fileKey = z.string().describe("The file key (from the Figma URL)");

/** The events Figma can deliver to a team webhook. */
export const webhookEventSchema = z.enum([
  "PING",
  "FILE_UPDATE",
  "FILE_VERSION_UPDATE",
  "FILE_DELETE",
  "LIBRARY_PUBLISH",
  "FILE_COMMENT",
  "DEV_MODE_STATUS_UPDATE",
]) satisfies z.ZodType<WebhookV2Event>;
