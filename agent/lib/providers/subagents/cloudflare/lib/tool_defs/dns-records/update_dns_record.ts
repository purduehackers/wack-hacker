import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { cloudflare } from "../../client.ts";
import { recordInput } from "../../constants.ts";

export const update_dns_record = defineTool({
  description:
    "Overwrite a DNS record. Every field is replaced, so any optional field you omit is cleared — read the record with get_dns_record first and pass its current values for anything you are not changing.",
  access: { risk: "write" },
  input: recordInput.safeExtend({ record_id: z.string().min(1) }),
  execute: async ({ record_id, ...record }) =>
    JSON.stringify(await cloudflare().dns.records.update(record_id, record)),
});
