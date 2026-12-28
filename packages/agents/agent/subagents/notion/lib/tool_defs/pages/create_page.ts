import type { CreatePageParameters } from "@notionhq/client/build/src/api-endpoints";
import { Result } from "better-result";
import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { toolJsonObject } from "../../../../../lib/schema.ts";
import { notion, resolveDataSourceId } from "../../client.ts";
import { invalidNotionInput, isCreatePageProperties, pageDecoration } from "../../notion-input.ts";

export const create_page = defineTool({
  description: `Create a new Notion page. Can be a subpage of another page, or a new entry in a database. Pass markdown for the page body — the first # heading becomes the title if properties.title is omitted. For database entries, set properties matching the database schema (use retrieve_database first).`,
  access: { risk: "write" },
  input: z.strictObject({
    parent_type: z.enum(["page_id", "database_id"]).describe("Parent type"),
    parent_id: z.string().describe("Parent page or database UUID"),
    properties: toolJsonObject.optional().describe("Page properties (Notion property format)"),
    markdown: z.string().optional().describe("Page body content as markdown"),
    icon: z.string().optional().describe("Emoji or external URL for page icon"),
    cover: z.url().optional().describe("External URL for page cover image"),
  }),
  execute: async ({ parent_type, parent_id, properties, markdown, icon, cover }) => {
    const pageProperties = properties ?? {};
    if (!isCreatePageProperties(pageProperties)) {
      return invalidNotionInput("Specify a supported type for each page property");
    }
    const params: CreatePageParameters = {
      properties: pageProperties,
      ...pageDecoration(icon, cover),
    };
    if (parent_type === "page_id") {
      params.parent = { type: "page_id", page_id: parent_id };
    } else {
      const source = await resolveDataSourceId(parent_id);
      if (Result.isError(source)) return source;
      params.parent = { type: "data_source_id", data_source_id: source.value };
    }
    if (markdown !== undefined) {
      params.markdown = markdown;
      params.markdown_version = "v2";
    }

    const page = await notion.pages.create(params);
    return {
      id: page.id,
      url: "url" in page ? page.url : undefined,
      created_time: "created_time" in page ? page.created_time : undefined,
    };
  },
});
