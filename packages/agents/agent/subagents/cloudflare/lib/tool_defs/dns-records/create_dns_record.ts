import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { cloudflare } from "../../client.ts";
import { recordInput } from "../../constants.ts";

export const create_dns_record = defineTool({
  description:
    "Create a DNS record. Supported types: A, AAAA, CNAME, MX, NS, TXT. MX requires priority.",
  access: { risk: "write" },
  input: recordInput,
  execute: async (record) => JSON.stringify(await cloudflare().dns.records.create(record)),
});
