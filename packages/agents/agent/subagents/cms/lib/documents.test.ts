import { expect, test } from "bun:test";

import { documentSchema, richTextParagraph } from "./documents.ts";
import { projectRsvp, projectServiceAccount, projectUgrant, projectUser } from "./projections.ts";

test("account reads discard credential fields before a tool returns them", () => {
  const user = documentSchema("users").safeParse({ id: 0, password: "private", hash: "private" });
  const account = documentSchema("service-accounts").safeParse({
    name: "test",
    revoked: false,
    apiKey: "private",
  });
  expect(user.data).toStrictEqual({ id: 0 });
  expect(account.data).toStrictEqual({ name: "test", revoked: false });
  if (user.success && account.success) {
    expect(projectUser(user.data).href).toEndWith("/users/0");
    expect(projectServiceAccount(account.data).revoked).toBe(false);
  }
});

test("bare IDs and populated relationships give the same event and image IDs", () => {
  expect(projectRsvp({ event: 0 }).event_id).toBe(0);
  expect(projectRsvp({ event: { id: 0 } }).event_id).toBe(0);
  expect(projectUgrant({ image: "asset" }).image_id).toBe("asset");
  expect(projectUgrant({ image: { id: "asset", url: "/image" } })).toMatchObject({
    image_id: "asset",
    image_url: "/image",
  });
});

test("event descriptions preserve text and explicit inherited Lexical directions", () => {
  const { root } = richTextParagraph("Q&A");
  const paragraph = root.children[0];
  expect(root.direction).toBeNull();
  expect(paragraph?.direction).toBeNull();
  expect(paragraph?.children[0]?.text).toBe("Q&A");
});
