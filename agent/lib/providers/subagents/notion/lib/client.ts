import { Client } from "@notionhq/client";
import type {
  GetDatabaseResponse,
  RichTextItemResponse,
} from "@notionhq/client/build/src/api-endpoints";
import { Result } from "better-result";

import { UpstreamError } from "../../../../../../shared/core/errors.ts";
import { env } from "../../../env.ts";

// This version supports block positions and still returns all CRM properties by default.
const options = { notionVersion: "2026-03-11" };
export const notion = new Client(
  env.NOTION_TOKEN === undefined ? options : { ...options, auth: env.NOTION_TOKEN },
);

/** Extract plain text from a Notion rich_text array. */
export function richTextToPlain(richText: RichTextItemResponse[]) {
  return richText.map((t) => t.plain_text).join("");
}

/** Select the first data source or explain why the database cannot supply one. */
export function firstDataSourceId(database: GetDatabaseResponse): Result<string, UpstreamError> {
  const full = "data_sources" in database;
  const first = full ? database.data_sources[0] : undefined;
  if (first !== undefined) return Result.ok(first.id);
  return Result.err(
    new UpstreamError({
      service: "Notion",
      status: 502,
      detail: full
        ? `Notion database ${database.id} has no data source`
        : `Notion returned a partial database response for ${database.id}`,
    }),
  );
}

/** Resolve the v5 data-source child behind a database container. */
export async function resolveDataSourceId(
  databaseId: string,
): Promise<Result<string, UpstreamError>> {
  const database = await notion.databases.retrieve({ database_id: databaseId });
  return firstDataSourceId(database);
}
