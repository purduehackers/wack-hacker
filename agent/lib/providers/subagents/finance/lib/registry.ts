/** @fileoverview Deferred finance operations for the Eve agent. */
import type { DomainToolSpec } from "../../../lib/policy/domain-tools.ts";
import { get_balance } from "./tool_defs/base/get_balance.ts";
import { get_organization } from "./tool_defs/base/get_organization.ts";
import { get_transaction } from "./tool_defs/base/get_transaction.ts";
import { list_transactions } from "./tool_defs/base/list_transactions.ts";
import { list_card_charges } from "./tool_defs/card-charges/list_card_charges.ts";
import { donation_totals } from "./tool_defs/donations/donation_totals.ts";
import { get_donation } from "./tool_defs/donations/get_donation.ts";
import { list_donations } from "./tool_defs/donations/list_donations.ts";
import { get_invoice } from "./tool_defs/invoices/get_invoice.ts";
import { list_invoices } from "./tool_defs/invoices/list_invoices.ts";
import { list_open_invoices } from "./tool_defs/invoices/list_open_invoices.ts";
import { get_receipt_status } from "./tool_defs/receipts/get_receipt_status.ts";
import { list_missing_receipts } from "./tool_defs/receipts/list_missing_receipts.ts";
import { find_transactions } from "./tool_defs/transactions/find_transactions.ts";
import { get_transfer } from "./tool_defs/transfers/get_transfer.ts";
import { list_transfers } from "./tool_defs/transfers/list_transfers.ts";

export const FINANCE_TOOLS = {
  donation_totals,
  find_transactions,
  get_balance,
  get_donation,
  get_invoice,
  get_organization,
  get_receipt_status,
  get_transaction,
  get_transfer,
  list_card_charges,
  list_donations,
  list_invoices,
  list_missing_receipts,
  list_open_invoices,
  list_transactions,
  list_transfers,
} as const satisfies Record<string, DomainToolSpec>;
