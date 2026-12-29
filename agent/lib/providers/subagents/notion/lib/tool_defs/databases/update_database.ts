import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { toolJsonObject } from "../../../../../lib/schema.ts";
import { notion, resolveDataSourceId, richTextToPlain } from "../../client.ts";
import { invalidNotionInput, isUpdateDataSourceProperties } from "../../notion-input.ts";

export const update_database = defineTool({
  description: `Update a database's title or property schema. To add a property, include it in properties. To rename, use the property ID as the key. To delete, set the property to null.`,
  access: { risk: "write" },
  input: z.strictObject({
    database_id: z.string().describe("Database UUID"),
    title: z.string().optional().describe("New database title"),
    properties: toolJsonObject
      .optional()
      .describe("Properties to add, update, or remove (set to null)"),
  }),
  execute: async ({ database_id, title, properties }) => {
    if (properties !== undefined) {
      if (!isUpdateDataSourceProperties(properties)) {
        return invalidNotionInput(
          "Use a column definition, a rename or an explicit null for deletion",
        );
      }
      const source = await resolveDataSourceId(database_id);
      if (Result.isError(source)) return source;
      await notion.dataSources.update({ data_source_id: source.value, properties });
    }
    if (title !== undefined) {
      await notion.databases.update({ database_id, title: [{ text: { content: title } }] });
    }
    const db = await notion.databases.retrieve({ database_id });
    return {
      id: db.id,
      url: "url" in db ? db.url : undefined,
      title: "title" in db ? richTextToPlain(db.title) : title,
    };
  },
});
