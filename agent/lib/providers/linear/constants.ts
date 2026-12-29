import {
  InitiativeStatus,
  InitiativeUpdateHealthType,
  ProjectUpdateHealthType,
  UserRoleType,
} from "@linear/sdk";
import { z } from "zod";

export const issueRelationSchema = z
  .array(
    z.strictObject({
      issueId: z.string().describe("Issue identifier (e.g. TEAM-123) or UUID"),
      type: z.enum([
        "isBlocking",
        "isBlockedBy",
        "isRelatedTo",
        "isDuplicateOf",
        "isDuplicatedBy",
        "unrelatedTo",
      ]),
    }),
  )
  .optional()
  .describe("Relations to add or remove");

/**
 * JSON Schema drops regular expression flags. List both cases so the model
 * sees the same six-digit hex colors that Linear accepts.
 */
export const hexColor = z.stringFormat("hex-color", /^#[0-9a-fA-F]{6}$/u);

/** Create and update share these constraints so the tools accept the same issue fields. */
export const issueFields = {
  title: z.string().exactOptional(),
  description: z.string().exactOptional(),
  assigneeId: z.string().exactOptional(),
  stateId: z.string().exactOptional(),
  priority: z
    .literal([0, 1, 2, 3, 4])
    .exactOptional()
    .describe("0=None, 1=Urgent, 2=High, 3=Normal, 4=Low"),
  projectId: z.string().exactOptional(),
  projectMilestoneId: z.string().exactOptional(),
  labelIds: z.array(z.string()).exactOptional(),
  dueDate: z.iso.date().exactOptional().describe("ISO date YYYY-MM-DD"),
  cycleId: z.string().exactOptional(),
  parentId: z.string().exactOptional().describe("Parent issue ID for sub-issues"),
};

export const projectUpdateHealth = z.enum(ProjectUpdateHealthType).exactOptional();

export const initiativeUpdateHealth = z.enum(InitiativeUpdateHealthType).exactOptional();

export const initiativeStatus = z.enum(InitiativeStatus);

/** Members use the `User` role in Linear's API. */
export const INVITE_ROLE = {
  admin: UserRoleType.Admin,
  member: UserRoleType.User,
  guest: UserRoleType.Guest,
} satisfies Record<"admin" | "member" | "guest", UserRoleType>;
