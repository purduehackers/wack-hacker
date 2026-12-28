import { expect, test } from "bun:test";

import { wireNull } from "@repo/shared/json";

import { assertToolOutput } from "../../../lib/serialization.ts";
import { projectFiles, summarizeFile, webhookDetails, webhooks } from "./responses.ts";

test("Figma webhook lookups and team listings omit verification passcodes", () => {
  const hook = {
    id: "1",
    context: "team",
    context_id: "2",
    event_type: "FILE_UPDATE",
    endpoint: "https://example.org/hook",
    status: "ACTIVE",
    description: wireNull,
    passcode: "private",
  };
  const summary = {
    id: "1",
    context: "team",
    contextId: "2",
    eventType: "FILE_UPDATE",
    endpoint: "https://example.org/hook",
    status: "ACTIVE",
    description: wireNull,
  };
  expect(assertToolOutput(webhookDetails.parse(hook))).toStrictEqual(summary);
  expect(assertToolOutput(webhooks.parse({ webhooks: [hook] }))).toStrictEqual({
    webhooks: [summary],
  });
});

test("search results without thumbnails still serialize and include the project name", () => {
  const file = { key: "file", name: "Badges", last_modified: "2026-01-01" };
  expect(assertToolOutput(summarizeFile(file, "Hack Night"))).toStrictEqual({
    key: "file",
    name: "Badges",
    lastModified: file.last_modified,
    url: "https://www.figma.com/file/file",
    projectName: "Hack Night",
  });
  expect(projectFiles.safeParse({ files: [{ name: "Missing key" }] }).success).toBe(false);
});
