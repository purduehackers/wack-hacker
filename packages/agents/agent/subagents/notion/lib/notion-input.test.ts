import { expect, test } from "bun:test";

import { wireNull } from "@repo/shared/json";

import {
  dataSourceQuery,
  isBlockChildren,
  isQuerySorts,
  isUpdateDataSourceProperties,
  pageDecoration,
} from "./notion-input.ts";

test("database and CRM queries omit absent fields and keep cursor pagination", () => {
  const first = {
    filter: undefined,
    sorts: undefined,
    page_size: undefined,
    start_cursor: undefined,
  };
  expect(dataSourceQuery("source", first)).toStrictEqual({
    data_source_id: "source",
    page_size: 25,
  });
  const next = { ...first, page_size: 10, start_cursor: "cursor" };
  expect(dataSourceQuery("source", next)).toStrictEqual({
    data_source_id: "source",
    page_size: 10,
    start_cursor: "cursor",
  });
  const target = { property: "Title", direction: "ascending" };
  expect(isQuerySorts([target])).toBe(true);
  expect(isQuerySorts([{ ...target, timestamp: "created_time" }])).toBe(false);
});

test("a column deletion requires an explicit null", () => {
  expect(isUpdateDataSourceProperties({ Old: wireNull })).toBe(true);
  expect(isUpdateDataSourceProperties({ Old: undefined })).toBe(false);
  expect(isUpdateDataSourceProperties({ Old: {} })).toBe(false);
});

test("each child block must have one matching content kind", () => {
  const child = { type: "paragraph", paragraph: { rich_text: [] } };
  expect(isBlockChildren([child])).toBe(true);
  expect(isBlockChildren([{ ...child, type: "quote" }])).toBe(false);
  expect(isBlockChildren([{ ...child, quote: { rich_text: [] } }])).toBe(false);
  expect(isBlockChildren([])).toBe(false);
});

test("page decoration never clears the field omitted by the caller", () => {
  const url = "https://example.com/icon.png";
  expect(pageDecoration(undefined, url)).toStrictEqual({
    cover: { type: "external", external: { url } },
  });
  expect(pageDecoration(url, undefined)).toStrictEqual({
    icon: { type: "external", external: { url } },
  });
  expect(pageDecoration("🎯", undefined)).toStrictEqual({ icon: { type: "emoji", emoji: "🎯" } });
});
