/** @fileoverview Deferred notion operations for the Eve agent. */
import type { DomainToolSpec } from "../../../lib/policy/domain-tools.ts";
import { list_users } from "./tool_defs/base/list_users.ts";
import { retrieve_database } from "./tool_defs/base/retrieve_database.ts";
import { retrieve_page } from "./tool_defs/base/retrieve_page.ts";
import { search_notion } from "./tool_defs/base/search_notion.ts";
import { append_block_children } from "./tool_defs/blocks/append_block_children.ts";
import { delete_block } from "./tool_defs/blocks/delete_block.ts";
import { list_block_children } from "./tool_defs/blocks/list_block_children.ts";
import { retrieve_block } from "./tool_defs/blocks/retrieve_block.ts";
import { update_block } from "./tool_defs/blocks/update_block.ts";
import { create_comment } from "./tool_defs/comments/create_comment.ts";
import { list_comments } from "./tool_defs/comments/list_comments.ts";
import { retrieve_comment } from "./tool_defs/comments/retrieve_comment.ts";
import { archive_database } from "./tool_defs/databases/archive_database.ts";
import { create_database } from "./tool_defs/databases/create_database.ts";
import { query_database } from "./tool_defs/databases/query_database.ts";
import { update_database } from "./tool_defs/databases/update_database.ts";
import { archive_page } from "./tool_defs/pages/archive_page.ts";
import { create_page } from "./tool_defs/pages/create_page.ts";
import { read_page_content } from "./tool_defs/pages/read_page_content.ts";
import { retrieve_bot_user } from "./tool_defs/pages/retrieve_bot_user.ts";
import { retrieve_page_property } from "./tool_defs/pages/retrieve_page_property.ts";
import { retrieve_user } from "./tool_defs/pages/retrieve_user.ts";
import { update_page } from "./tool_defs/pages/update_page.ts";
import { update_page_content } from "./tool_defs/pages/update_page_content.ts";

export const NOTION_TOOLS = {
  append_block_children,
  archive_database,
  archive_page,
  create_comment,
  create_database,
  create_page,
  delete_block,
  list_block_children,
  list_comments,
  list_users,
  query_database,
  read_page_content,
  retrieve_block,
  retrieve_bot_user,
  retrieve_comment,
  retrieve_database,
  retrieve_page,
  retrieve_page_property,
  retrieve_user,
  search_notion,
  update_block,
  update_database,
  update_page,
  update_page_content,
} as const satisfies Record<string, DomainToolSpec>;
