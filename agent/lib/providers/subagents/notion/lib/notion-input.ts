/** @fileoverview Validate tool input and build Notion SDK parameters. */

import type {
  AppendBlockChildrenParameters,
  CreateDatabaseParameters,
  CreatePageParameters,
  QueryDataSourceParameters,
  UpdateBlockParameters,
  UpdateDataSourceParameters,
  UpdatePageParameters,
} from "@notionhq/client/build/src/api-endpoints";
import { Result } from "better-result";
import { json, z } from "zod";

import { InvalidInput } from "../../../../../../shared/core/errors.ts";

type QueryFilter = NonNullable<QueryDataSourceParameters["filter"]>;
type QuerySorts = NonNullable<QueryDataSourceParameters["sorts"]>;
type CreatePageProperties = NonNullable<CreatePageParameters["properties"]>;
type UpdatePageProperties = NonNullable<UpdatePageParameters["properties"]>;
type CreateDataSourceProperties = NonNullable<
  NonNullable<CreateDatabaseParameters["initial_data_source"]>["properties"]
>;
type UpdateDataSourceProperties = NonNullable<UpdateDataSourceParameters["properties"]>;

type UnionKeys<T> = T extends unknown ? keyof T : never;
type CreatePageProperty = CreatePageProperties[string];
type DataSourceProperty = CreateDataSourceProperties[string];
type PagePropertyKind = Exclude<UnionKeys<CreatePageProperty>, "id" | "name" | "type">;
type DataSourcePropertyKind = Exclude<UnionKeys<DataSourceProperty>, "id" | "name" | "type">;
type AppendBlockChild = AppendBlockChildrenParameters["children"][number];
type BlockKind = Exclude<
  UnionKeys<UpdateBlockParameters | AppendBlockChild>,
  "block_id" | "children" | "in_trash" | "object" | "type"
>;

const jsonValueSchema = json();
type JsonValue = z.output<typeof jsonValueSchema>;
/** A JSON object — the shape every fragment of a Notion request body must have. */
const jsonObjectSchema = z.record(z.string(), jsonValueSchema);
type JsonObject = z.output<typeof jsonObjectSchema>;

const pagePropertyKind = z.enum([
  "title",
  "rich_text",
  "number",
  "select",
  "multi_select",
  "status",
  "date",
  "people",
  "files",
  "checkbox",
  "url",
  "email",
  "phone_number",
  "relation",
  "place",
  "verification",
]) satisfies z.ZodType<PagePropertyKind>;
const dataSourcePropertyKind = z.enum([
  "title",
  "rich_text",
  "number",
  "select",
  "multi_select",
  "status",
  "date",
  "people",
  "files",
  "checkbox",
  "url",
  "email",
  "phone_number",
  "formula",
  "relation",
  "rollup",
  "created_time",
  "created_by",
  "last_edited_time",
  "last_edited_by",
  "unique_id",
]) satisfies z.ZodType<DataSourcePropertyKind>;
const blockKind = z.enum([
  "paragraph",
  "heading_1",
  "heading_2",
  "heading_3",
  "heading_4",
  "bulleted_list_item",
  "numbered_list_item",
  "to_do",
  "toggle",
  "code",
  "quote",
  "callout",
  "divider",
  "breadcrumb",
  "table_of_contents",
  "embed",
  "bookmark",
  "image",
  "video",
  "pdf",
  "file",
  "audio",
  "equation",
  "link_to_page",
  "table_row",
  "table",
  "column",
  "synced_block",
  "template",
]) satisfies z.ZodType<BlockKind>;

const queryTimestamp = z.enum(["created_time", "last_edited_time"]);
const propertyFilterSchema = z.looseObject({ property: z.string() });
const timestampFilterSchema = z.looseObject({ timestamp: queryTimestamp });
const sortDirection = z.enum(["ascending", "descending"]);
/** Exactly one sort target: a property name or a timestamp, never both nor neither. */
const querySortsSchema = z.array(
  z.xor([
    z.looseObject({ property: z.string(), direction: sortDirection }),
    z.looseObject({ timestamp: queryTimestamp, direction: sortDirection }),
  ]),
);
const titlePropertySchema = z.looseObject({ title: jsonValueSchema });
const renamedPropertySchema = z.looseObject({ name: z.string() });
const updateBlockEnvelopeSchema = z.looseObject({
  block_id: z.string(),
  in_trash: z.boolean().optional(),
});
const blockChildrenSchema = z.array(jsonObjectSchema).min(1);
const updateBlockMetadataKey = z.enum(["block_id", "in_trash", "type"]);
const appendBlockMetadataKey = z.enum(["object", "type"]);

function hasPropertyKind(value: JsonValue, kind: z.ZodType<string>): boolean {
  const object = jsonObjectSchema.safeParse(value);
  return object.success && Object.keys(object.data).some((key) => kind.safeParse(key).success);
}

/** Check each branch of a Notion filter for a property or timestamp condition. */
export function isQueryFilter(value: unknown): value is QueryFilter {
  const object = jsonObjectSchema.safeParse(value);
  if (!object.success) return false;
  const filter = object.data;
  const group = filter.and ?? filter.or;
  if (group !== undefined) return Array.isArray(group) && group.every(isQueryFilter);
  if (propertyFilterSchema.safeParse(filter).success) {
    return Object.entries(filter).some(
      ([key, condition]) => key !== "property" && jsonObjectSchema.safeParse(condition).success,
    );
  }
  const timestamp = timestampFilterSchema.safeParse(filter);
  if (timestamp.success) {
    return jsonObjectSchema.safeParse(filter[timestamp.data.timestamp]).success;
  }
  return false;
}

/** Require one sort target and a direction for each entry. */
export function isQuerySorts(value: unknown): value is QuerySorts {
  return querySortsSchema.safeParse(value).success;
}

/** Check that each page field has a supported Notion property kind. */
export function isCreatePageProperties(value: unknown): value is CreatePageProperties {
  const object = jsonObjectSchema.safeParse(value);
  return (
    object.success &&
    Object.values(object.data).every((item) => hasPropertyKind(item, pagePropertyKind))
  );
}

/** Page updates accept the same property kinds as page creation. */
export function isUpdatePageProperties(value: unknown): value is UpdatePageProperties {
  return isCreatePageProperties(value);
}

/** Require a title column and check each column kind. */
export function isCreateDataSourceProperties(value: unknown): value is CreateDataSourceProperties {
  const object = jsonObjectSchema.safeParse(value);
  if (!object.success) return false;
  const properties = Object.values(object.data);
  return (
    properties.every((item) => hasPropertyKind(item, dataSourcePropertyKind)) &&
    properties.some((item) => titlePropertySchema.safeParse(item).success)
  );
}

/** Allow column definitions, renames and explicit null values for deletion. */
export function isUpdateDataSourceProperties(value: unknown): value is UpdateDataSourceProperties {
  const object = jsonObjectSchema.safeParse(value);
  return (
    object.success &&
    Object.values(object.data).every(
      (item) =>
        item === null ||
        renamedPropertySchema.safeParse(item).success ||
        hasPropertyKind(item, dataSourcePropertyKind),
    )
  );
}

function hasSingleBlockKind(value: JsonObject, metadataKey: z.ZodType<string>): boolean {
  const propertyNames = Object.keys(value);
  if (
    !propertyNames.every(
      (candidate) =>
        metadataKey.safeParse(candidate).success || blockKind.safeParse(candidate).success,
    )
  ) {
    return false;
  }
  const present = propertyNames.filter((candidate) => blockKind.safeParse(candidate).success);
  if (present.length > 1) return false;
  if (!present.every((candidate) => jsonObjectSchema.safeParse(value[candidate]).success)) {
    return false;
  }
  if (value.type === undefined) return true;
  // `present[0]` is a block-kind name, so this also rejects a non-string `type`
  // and a `type` declared with no matching block payload.
  return present[0] === value.type;
}

/** Check the block ID, archive flag and content kind before an update. */
export function isUpdateBlockParameters(value: unknown): value is UpdateBlockParameters {
  const object = jsonObjectSchema.safeParse(value);
  return (
    object.success &&
    updateBlockEnvelopeSchema.safeParse(object.data).success &&
    hasSingleBlockKind(object.data, updateBlockMetadataKey)
  );
}

/** Require at least one child and a single content kind for each child. */
export function isBlockChildren(
  value: unknown,
): value is AppendBlockChildrenParameters["children"] {
  const children = blockChildrenSchema.safeParse(value);
  return (
    children.success &&
    children.data.every(
      (child) =>
        hasSingleBlockKind(child, appendBlockMetadataKey) &&
        Object.keys(child).some((key) => blockKind.safeParse(key).success),
    )
  );
}

/** Report invalid tool input before the SDK contacts Notion. */
export function invalidNotionInput(issue: string) {
  return Result.err(new InvalidInput({ subject: "Notion input", issues: [issue] }));
}

/** Omit the cursor for the first page of a Notion list. */
export function pagination(page_size: number, start_cursor?: string) {
  return start_cursor === undefined ? { page_size } : { page_size, start_cursor };
}

/** Build the same query for Notion databases and outreach records. */
export function dataSourceQuery(
  data_source_id: string,
  {
    filter,
    sorts,
    page_size,
    start_cursor,
  }: {
    filter: QueryFilter | undefined;
    sorts: QuerySorts | undefined;
    page_size: number | undefined;
    start_cursor: string | undefined;
  },
): QueryDataSourceParameters {
  const params: QueryDataSourceParameters = {
    data_source_id,
    ...pagination(page_size ?? 25, start_cursor),
  };
  if (filter !== undefined) params.filter = filter;
  if (sorts !== undefined) params.sorts = sorts;
  return params;
}

/** Convert page icons and covers without clearing fields the caller omitted. */
export function pageDecoration(icon: string | undefined, cover: string | undefined) {
  const decoration: Pick<CreatePageParameters, "icon" | "cover"> = {};
  if (icon) {
    decoration.icon = icon.startsWith("http")
      ? { type: "external", external: { url: icon } }
      : { type: "emoji", emoji: icon };
  }
  if (cover) decoration.cover = { type: "external", external: { url: cover } };
  return decoration;
}
