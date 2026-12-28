/** @fileoverview List and detail tools share HCB response schemas and compact projections. */
import { z } from "zod";

/** Build a link to the HCB web UI for a transaction id. */
export function hcbTxnUrl(id: string): string {
  return `https://hcb.hackclub.com/hcb/${id}`;
}

export const paginationInputShape = {
  per_page: z.int().min(1).max(100).optional().describe("Page size (default 50)"),
  page: z.int().min(1).optional().describe("Page number (default 1)"),
};

const paginationInputSchema = z.object(paginationInputShape);

/** Resolve pagination input to a query-string object with defaults. */
export function paginationQuery(input: z.input<typeof paginationInputSchema>) {
  return { per_page: input.per_page ?? 50, page: input.page ?? 1 };
}

export const hcbOrganizationSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  slug: z.string().optional(),
  category: z.string().optional(),
  transparent: z.boolean().optional(),
  website: z.string().optional(),
  description: z.string().optional(),
  balances: z
    .object({
      balance_cents: z.number().optional(),
      fee_balance_cents: z.number().optional(),
      incoming_balance_cents: z.number().optional(),
      total_raised: z.number().optional(),
    })
    .optional(),
});

const hcbReceiptsSummarySchema = z.object({
  count: z.number().optional(),
  missing: z.boolean().optional(),
});

export const hcbTransactionSchema = z.object({
  id: z.string().optional(),
  date: z.string().optional(),
  amount_cents: z.number().optional(),
  memo: z.string().optional(),
  type: z.string().optional(),
  pending: z.boolean().optional(),
  receipts: hcbReceiptsSummarySchema.optional(),
});
export type HcbTransaction = z.output<typeof hcbTransactionSchema>;

type HcbField = string | number | boolean | HcbTransaction["receipts"];

/** Omit absent HCB fields so Eve receives only JSON values. */
export function hcbFields<T extends Record<string, HcbField>>(fields: T): Partial<T> {
  const present: Partial<T> = {};
  for (const key in fields) {
    if (Object.hasOwn(fields, key) && fields[key] !== undefined) present[key] = fields[key];
  }
  return present;
}

/** Compact projection shared by every tool that returns an HCB transaction. */
export function projectTransaction(entry: HcbTransaction) {
  return hcbFields({
    id: entry.id,
    date: entry.date,
    amount_cents: entry.amount_cents,
    memo: entry.memo,
    type: entry.type,
    pending: entry.pending,
    receipts: entry.receipts,
    href: entry.id ? hcbTxnUrl(entry.id) : undefined,
  });
}

export const hcbDonationSchema = z.object({
  id: z.string().optional(),
  amount_cents: z.number().optional(),
  name: z.string().optional(),
  email: z.string().optional(),
  status: z.string().optional(),
  recurring: z.boolean().optional(),
  anonymous: z.boolean().optional(),
  created_at: z.string().optional(),
  message: z.string().optional(),
});
export type HcbDonation = z.output<typeof hcbDonationSchema>;

/** An anonymous donation must not leak the donor's name or address. */
export function projectDonation(entry: HcbDonation) {
  return hcbFields({
    id: entry.id,
    amount_cents: entry.amount_cents,
    donor: entry.anonymous ? "(anonymous)" : entry.name,
    email: entry.anonymous ? undefined : entry.email,
    status: entry.status,
    recurring: entry.recurring,
    created_at: entry.created_at,
    message: entry.message,
  });
}

export const hcbInvoiceSchema = z.object({
  id: z.string().optional(),
  amount_cents: z.number().optional(),
  sponsor: z
    .object({
      id: z.string().optional(),
      name: z.string().optional(),
      email: z.string().optional(),
    })
    .optional(),
  status: z.string().optional(),
  due_date: z.string().optional(),
  memo: z.string().optional(),
  created_at: z.string().optional(),
  paid_at: z.string().optional(),
});
export type HcbInvoice = z.output<typeof hcbInvoiceSchema>;

/** Flatten sponsor details for invoice searches and lookups. */
export function projectInvoice(entry: HcbInvoice) {
  return hcbFields({
    id: entry.id,
    amount_cents: entry.amount_cents,
    sponsor: entry.sponsor?.name,
    sponsor_email: entry.sponsor?.email,
    status: entry.status,
    due_date: entry.due_date,
    paid_at: entry.paid_at,
    memo: entry.memo,
    created_at: entry.created_at,
  });
}

export const hcbTransferSchema = z.object({
  id: z.string().optional(),
  amount_cents: z.number().optional(),
  memo: z.string().optional(),
  status: z.string().optional(),
  created_at: z.string().optional(),
  sender: z
    .object({ id: z.string().optional(), name: z.string().optional(), slug: z.string().optional() })
    .optional(),
  receiver: z
    .object({ id: z.string().optional(), name: z.string().optional(), slug: z.string().optional() })
    .optional(),
});
export type HcbTransfer = z.output<typeof hcbTransferSchema>;

/** Either side of a transfer may be an org HCB names only by slug. */
export function projectTransfer(entry: HcbTransfer) {
  return hcbFields({
    id: entry.id,
    amount_cents: entry.amount_cents,
    memo: entry.memo,
    status: entry.status,
    created_at: entry.created_at,
    sender: entry.sender?.name ?? entry.sender?.slug,
    receiver: entry.receiver?.name ?? entry.receiver?.slug,
  });
}
