import { expect, test } from "bun:test";

import { assertToolOutput } from "../../../lib/serialization.ts";
import { projectDonation, projectInvoice, projectTransaction, projectTransfer } from "./records.ts";

test("anonymous donations hide donor identity before Eve serializes the record", () => {
  const donation = projectDonation({
    anonymous: true,
    email: "donor@example.org",
    name: "Private Donor",
    amount_cents: 1250,
    recurring: false,
  });
  expect(assertToolOutput(donation)).toStrictEqual({
    donor: "(anonymous)",
    amount_cents: 1250,
    recurring: false,
  });
});

test("sparse HCB records retain zero amounts and false flags", () => {
  const transaction = projectTransaction({
    amount_cents: 0,
    pending: false,
    receipts: { count: 0, missing: false },
  });
  expect(assertToolOutput(transaction)).toStrictEqual({
    amount_cents: 0,
    pending: false,
    receipts: { count: 0, missing: false },
  });
  expect(assertToolOutput(projectInvoice({ id: "invoice" }))).toStrictEqual({ id: "invoice" });
  expect(assertToolOutput(projectTransfer({ receiver: { slug: "club" } }))).toStrictEqual({
    receiver: "club",
  });
});
