import { Result } from "better-result";
import { z } from "zod";

import { InvalidInput } from "../../../../../../shared/core/errors.ts";
import { COMPANIES_DATA_SOURCE_ID, CONTACTS_DATA_SOURCE_ID } from "./constants.ts";

const recipientPage = z.object({
  parent: z.discriminatedUnion("type", [
    z.object({ type: z.literal("data_source_id"), data_source_id: z.string() }),
    z.object({ type: z.literal("database_id"), database_id: z.string() }),
  ]),
  properties: z.object({
    "Do Not Contact": z.object({ type: z.literal("checkbox"), checkbox: z.boolean() }),
  }),
});

function refuse(reason: string) {
  return Result.err(new InvalidInput({ subject: "CRM recipient", issues: [reason] }));
}

/** Allow a send only when Notion confirms both the CRM source and an unchecked opt-out. */
export function checkRecipient(
  page: unknown,
  target: "company" | "contact",
  pageId: string,
): Result<void, InvalidInput> {
  const recipient = recipientPage.safeParse(page);
  if (!recipient.success) {
    return refuse("could not verify the target page's data source and Do Not Contact checkbox");
  }

  const { parent, properties } = recipient.data;
  const actual = parent.type === "data_source_id" ? parent.data_source_id : parent.database_id;
  const expected = target === "company" ? COMPANIES_DATA_SOURCE_ID : CONTACTS_DATA_SOURCE_ID;
  if (actual !== expected) {
    return refuse(`page ${pageId} does not belong to the ${target} data source`);
  }
  if (properties["Do Not Contact"].checkbox) {
    return refuse("Do Not Contact is set on this page");
  }
  return Result.ok();
}
