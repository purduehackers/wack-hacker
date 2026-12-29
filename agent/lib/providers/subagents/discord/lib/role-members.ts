import { Result } from "better-result";
import { Routes } from "discord-api-types/v10";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../../../../../shared/core/discord/index.ts";
import { discordRest } from "./client.ts";
import { memberId, roleId } from "./constants.ts";

/** One immutable role and an explicit selection in the pending Eve call. */
export const roleMembers = z.strictObject({
  role_id: roleId,
  member_id: z
    .union([memberId, z.array(memberId).min(1).max(500)])
    .describe(
      "One user ID, or the full list of user IDs for the same role change. Use one array for a group.",
    ),
});

/** Count and execute the same unique set of member IDs. */
export function membersOf(input: z.output<typeof roleMembers>): string[] {
  return [...new Set(Array.isArray(input.member_id) ? input.member_id : [input.member_id])];
}

/** Apply only the proposed changes, preserving partial failures without replaying successes. */
export async function changeRole(
  input: z.output<typeof roleMembers>,
  method: "put" | "delete",
  rest: Pick<ReturnType<typeof discordRest>, "put" | "delete"> = discordRest(),
) {
  const members = membersOf(input);
  const change = (id: string) =>
    rest[method](Routes.guildMemberRole(DISCORD_GUILD_ID, id, input.role_id));
  if (!Array.isArray(input.member_id)) {
    await change(input.member_id);
    return { success: true, member: input.member_id, role: input.role_id };
  }
  // Keep Discord's shared rate limiter in charge. Do not replay successful
  // writes when one member has left or a request fails midway through a group.
  const failed: string[] = [];
  for (let index = 0; index < members.length; index += 4) {
    const chunk = members.slice(index, index + 4);
    const outcomes = await Promise.all(
      chunk.map(async (id) =>
        Result.tryPromise(async () => {
          await change(id);
        }),
      ),
    );
    for (const [offset, result] of outcomes.entries()) {
      const id = chunk[offset];
      if (id !== undefined && Result.isError(result)) failed.push(id);
    }
  }
  return {
    success: failed.length === 0,
    role: input.role_id,
    requested: members.length,
    succeeded: members.length - failed.length,
    failed,
  };
}
