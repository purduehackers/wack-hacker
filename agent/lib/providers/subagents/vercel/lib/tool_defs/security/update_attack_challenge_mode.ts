import { Result } from "better-result";
import { z } from "zod";

import { InvalidInput } from "../../../../../../../../shared/core/errors.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { vercel } from "../../client.ts";
import { epochMillis, TEAM } from "../../constants.ts";

export const update_attack_challenge_mode = defineTool({
  description:
    "Enable or disable attack challenge mode (shows a managed challenge page to suspected bots).",
  access: { risk: "destructive" },
  input: z.strictObject({
    project_id: z.string(),
    attackModeEnabled: z.boolean(),
    attackModeActiveUntil: epochMillis
      .optional()
      .describe("Provide the expiry in Unix milliseconds only when enabling challenge mode"),
  }),
  execute: async ({ project_id, attackModeEnabled, attackModeActiveUntil }) => {
    if (attackModeEnabled !== (attackModeActiveUntil !== undefined)) {
      return Result.err(
        new InvalidInput({
          subject: "attackModeActiveUntil",
          issues: ["Provide the expiry when enabling challenge mode and omit it when disabling."],
        }),
      );
    }
    const result = await vercel().security.updateAttackChallengeMode({
      ...TEAM,
      requestBody:
        attackModeActiveUntil !== undefined
          ? { projectId: project_id, attackModeEnabled: true, attackModeActiveUntil }
          : { projectId: project_id, attackModeEnabled: false },
    });
    return JSON.stringify(result);
  },
});
