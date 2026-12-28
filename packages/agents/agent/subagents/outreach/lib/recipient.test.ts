import { expect, test } from "bun:test";

import { Result } from "better-result";

import { COMPANIES_DATA_SOURCE_ID, CONTACTS_DATA_SOURCE_ID } from "./constants.ts";
import { checkRecipient } from "./recipient.ts";

const company = { type: "data_source_id", data_source_id: COMPANIES_DATA_SOURCE_ID };
const contact = { type: "database_id", database_id: CONTACTS_DATA_SOURCE_ID };
const properties = { "Do Not Contact": { type: "checkbox", checkbox: false } };

test("an unchecked opt-out permits outreach only for the matching CRM source", () => {
  const companyPage = { parent: company, properties };
  const contactPage = { parent: contact, properties };
  expect(Result.isOk(checkRecipient(companyPage, "company", "a"))).toBe(true);
  expect(Result.isOk(checkRecipient(contactPage, "contact", "b"))).toBe(true);
  expect(Result.isError(checkRecipient(companyPage, "contact", "a"))).toBe(true);
  expect(Result.isError(checkRecipient(contactPage, "company", "b"))).toBe(true);
});

test.each([
  { name: "missing parent", page: { properties } },
  { name: "missing source ID", page: { parent: { type: "data_source_id" }, properties } },
  {
    name: "workspace parent",
    page: { parent: { type: "workspace", workspace: true }, properties },
  },
  { name: "missing properties", page: { parent: company } },
  { name: "missing opt-out", page: { parent: company, properties: {} } },
])("refuses outreach for a page with $name", ({ page }) => {
  expect(Result.isError(checkRecipient(page, "company", "a"))).toBe(true);
});

test.each([
  { type: "checkbox", checkbox: true },
  { type: "checkbox" },
  { type: "checkbox", checkbox: "false" },
  { type: "checkbox", checkbox: 0 },
  { type: "select", checkbox: false },
])("refuses outreach for Do Not Contact %j", (flag) => {
  const page = { parent: company, properties: { "Do Not Contact": flag } };
  expect(Result.isError(checkRecipient(page, "company", "a"))).toBe(true);
});
