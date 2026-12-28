import { z } from "zod";

import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { pageLimit } from "../../constants.ts";
import { readVercelStream } from "../../streams.ts";

export const list_contract_commitments = defineTool({
  description: "List contractual billing commitments.",
  access: { risk: "read" },
  input: z.strictObject({
    limit: pageLimit.exactOptional(),
  }),
  execute: (input) => readVercelStream({ kind: "commitments", ...input }),
});
