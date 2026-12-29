/** @fileoverview Deferred outreach operations for the Eve agent. */
import type { DomainToolSpec } from "../../../lib/policy/domain-tools.ts";
import { get_company } from "./tool_defs/base/get_company.ts";
import { get_contact } from "./tool_defs/base/get_contact.ts";
import { get_deal } from "./tool_defs/base/get_deal.ts";
import { list_companies } from "./tool_defs/base/list_companies.ts";
import { list_contacts } from "./tool_defs/base/list_contacts.ts";
import { list_deals } from "./tool_defs/base/list_deals.ts";
import { retrieve_crm_schema } from "./tool_defs/base/retrieve_crm_schema.ts";
import { archive_company } from "./tool_defs/crm-writes/archive_company.ts";
import { archive_contact } from "./tool_defs/crm-writes/archive_contact.ts";
import { create_company } from "./tool_defs/crm-writes/create_company.ts";
import { create_contact } from "./tool_defs/crm-writes/create_contact.ts";
import { update_company_email } from "./tool_defs/crm-writes/update_company_email.ts";
import { update_company_next_followup } from "./tool_defs/crm-writes/update_company_next_followup.ts";
import { update_company_status } from "./tool_defs/crm-writes/update_company_status.ts";
import { update_contact_email } from "./tool_defs/crm-writes/update_contact_email.ts";
import { update_contact_status } from "./tool_defs/crm-writes/update_contact_status.ts";
import { create_deal } from "./tool_defs/deals-management/create_deal.ts";
import { update_deal } from "./tool_defs/deals-management/update_deal.ts";
import { update_deal_stage } from "./tool_defs/deals-management/update_deal_stage.ts";
import { find_email_for_lead } from "./tool_defs/email-enrichment/find_email_for_lead.ts";
import { verify_email } from "./tool_defs/email-enrichment/verify_email.ts";
import { send_outreach_email } from "./tool_defs/emails/send_outreach_email.ts";
import { get_email_status } from "./tool_defs/status-tracking/get_email_status.ts";

export const OUTREACH_TOOLS = {
  archive_company,
  archive_contact,
  create_company,
  create_contact,
  create_deal,
  find_email_for_lead,
  get_company,
  get_contact,
  get_deal,
  get_email_status,
  list_companies,
  list_contacts,
  list_deals,
  retrieve_crm_schema,
  send_outreach_email,
  update_company_email,
  update_company_next_followup,
  update_company_status,
  update_contact_email,
  update_contact_status,
  update_deal,
  update_deal_stage,
  verify_email,
} as const satisfies Record<string, DomainToolSpec>;
