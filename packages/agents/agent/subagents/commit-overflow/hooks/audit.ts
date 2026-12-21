import { defineDomainAuditHook } from "../../../lib/policy/domain-audit-hook.ts";
import { COMMIT_OVERFLOW_RUNTIME } from "../lib/runtime.ts";

export default defineDomainAuditHook({
  descriptorForTool: COMMIT_OVERFLOW_RUNTIME.descriptorForTool,
  domain: "commit-overflow",
  isToolName: COMMIT_OVERFLOW_RUNTIME.isToolName,
  label: "Commit Overflow",
});
