import { z } from "zod";

/** Cursor-style pagination (Notion, Sales SDK). Spread into a tool's `z.strictObject({...})`. */
export const cursorPaginationInputShape = {
  page_size: z.int().min(1).max(100).optional(),
  start_cursor: z.string().optional(),
};

/** The isQuerySorts guard requires exactly one property or timestamp per sort. */
export const notionSortSchema = z.strictObject({
  property: z.string().optional(),
  timestamp: z.enum(["created_time", "last_edited_time"]).optional(),
  direction: z.enum(["ascending", "descending"]),
});
