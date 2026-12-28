import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { hcbGet } from "../../client.ts";
import { hcbInvoiceSchema, projectInvoice } from "../../records.ts";

export const get_invoice = defineTool({
  description:
    "Get a single invoice by ID — sponsor name, amount_cents, status, due/paid dates, and memo.",
  access: { risk: "read" },
  input: z.strictObject({
    id: z.string().describe("Invoice ID"),
  }),
  execute: async ({ id }) => {
    const result = await hcbGet(`/invoices/${id}`, undefined, hcbInvoiceSchema);
    return result.map(projectInvoice);
  },
});
