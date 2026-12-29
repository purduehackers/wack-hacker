/** @fileoverview Discord MCP can edit roles but does not expose the separate position endpoint. */
import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { guildId } from "../../../../../shared/access.ts";
import { UpstreamError } from "../../../../../shared/core/errors.ts";
import { discordId } from "../../../../../shared/policy.ts";
import { defineDomainTool } from "../policy/domain-tools.ts";
import { discordRest } from "./client.ts";

const role = z.object({ id: discordId, position: z.int() });
export const positionRole = defineDomainTool({
  access: { risk: "write" },
  description: "Move a Discord role to a position in the Purdue Hackers role hierarchy.",
  input: z.strictObject({ role_id: discordId, position: z.int().positive() }),
  async execute({ role_id, position }, { abortSignal }) {
    const response = await discordRest().patch(Routes.guildRoles(guildId), {
      body: [{ id: role_id, position }],
      signal: abortSignal,
    });
    const moved = z
      .array(role)
      .safeParse(response)
      .data?.find((item) => item.id === role_id);
    return moved
      ? Result.ok(moved)
      : Result.err(
          new UpstreamError({
            service: "Discord",
            status: 502,
            detail: "Role position unconfirmed.",
          }),
        );
  },
});
