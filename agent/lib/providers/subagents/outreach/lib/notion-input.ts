import type { CreatePageParameters } from "@notionhq/client/build/src/api-endpoints";
import { json, z } from "zod";

export {
  dataSourceQuery,
  invalidNotionInput,
  isQueryFilter,
  isQuerySorts,
} from "../../notion/lib/notion-input.ts";

type CreateProperties = CreatePageParameters["properties"];

const jsonObjectSchema = z.record(z.string(), json());

const propertyKind = z.enum([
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
]);

/** Restrict new rows to the property types that the CRM uses. */
export function isCreateProperties(value: unknown): value is CreateProperties {
  const object = jsonObjectSchema.safeParse(value);
  return (
    object.success &&
    Object.values(object.data).every((property) => {
      const candidate = jsonObjectSchema.safeParse(property);
      return (
        candidate.success &&
        Object.keys(candidate.data).some((key) => propertyKind.safeParse(key).success)
      );
    })
  );
}
