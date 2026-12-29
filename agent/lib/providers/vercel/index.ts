import { z } from "zod";

import { defineDomainTool } from "../lib/policy/domain-tools.ts";
import { vercel } from "./client.ts";
import { TEAM } from "./constants.ts";
export { list_project_members } from "./list_project_members.ts";
export { remove_project_member } from "./remove_project_member.ts";
export { remove_team_member } from "./remove_team_member.ts";

const access = { risk: "destructive", minRole: "admin" } as const;

export const invite_team_member = defineDomainTool({
  description:
    "Invite one person to the Purdue Hackers Vercel team. An invitation does not grant immediate project access.",
  access,
  input: z.strictObject({ email: z.email(), role: z.enum(["MEMBER", "DEVELOPER", "VIEWER"]) }),
  async execute(input) {
    const invited = await vercel().teams.inviteUserToTeam({ ...TEAM, requestBody: [input] });
    return {
      uid: invited.uid,
      role: invited.role,
      invited:
        invited.email.toLowerCase() === input.email.toLowerCase() && invited.role === input.role,
    };
  },
});

export const add_project_member = defineDomainTool({
  description: "Give an existing Vercel team member access to a specific Purdue Hackers project.",
  access,
  input: z.strictObject({
    project_id_or_name: z.string().min(1),
    uid: z.string().min(1),
    role: z.enum(["PROJECT_VIEWER", "PROJECT_DEVELOPER", "ADMIN"]),
  }),
  async execute({ project_id_or_name, uid, role }) {
    return vercel().projectMembers.addProjectMember({
      ...TEAM,
      idOrName: project_id_or_name,
      requestBody: { uid, role },
    });
  },
});
