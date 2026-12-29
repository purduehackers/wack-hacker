import { expect, test } from "bun:test";

import { serializeEnvMetadata, serializeProjects, serializeTokenMetadata } from "./redaction.ts";

test("a missing environment response still serializes to JSON", () => {
  expect(serializeEnvMetadata(undefined)).toBe("null");
});

test("a missing token response still serializes to JSON", () => {
  expect(serializeTokenMetadata(undefined)).toBe("null");
});

test("a missing project response still serializes to JSON", () => {
  expect(serializeProjects(undefined)).toBe("null");
});

test("environment batches retain keys and failures without exposing any stored values", () => {
  const entry = {
    key: "DATABASE_URL",
    value: "cleartext",
    legacyValue: "legacy",
    vsmValue: "stored",
    internalContentHint: { encryptedValue: "encrypted" },
  };
  const failed = [{ error: { code: "duplicate", message: "cleartext" } }];
  expect(serializeEnvMetadata({ created: [entry], failed })).toBe(
    JSON.stringify({ created: [{ key: entry.key }], failed: [{ error: { code: "duplicate" } }] }),
  );
  expect(serializeEnvMetadata(entry)).toBe(JSON.stringify({ key: entry.key }));
});

test("project lookup hides embedded credentials", () => {
  const metadata = serializeProjects({
    projects: [
      { name: "site", env: [{ value: "cleartext" }], passwordProtection: { password: "guess" } },
    ],
  });
  expect(metadata).toContain("site");
  expect(metadata).not.toContain("cleartext");
  expect(metadata).not.toContain("guess");
});

test("token reads select metadata and exclude unfamiliar secret fields", () => {
  const token = { id: "tok_1", label: "dashboard", token: "private", anotherSecret: "private" };
  const metadata = { id: token.id, label: token.label };
  expect(serializeTokenMetadata(token)).toBe(JSON.stringify(metadata));
  expect(serializeTokenMetadata([token])).toBe(JSON.stringify([metadata]));
});
