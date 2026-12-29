import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { changeRole, roleMembers } from "../../role-members.ts";

export const remove_role = defineTool({
  access: { risk: "destructive" },
  description:
    "Remove one role from one or more members. For a group, resolve the exact IDs first and pass them all in one member_id array (up to 500). Never make one call per member.",
  input: roleMembers,
  execute: async (input) => changeRole(input, "delete"),
});
