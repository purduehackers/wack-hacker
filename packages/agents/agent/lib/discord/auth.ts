/** The authenticated assertion a Discord delivery carries into eve. */

import { DISCORD_GUILD_ID, roleFromMemberRoles } from "@repo/shared/discord";
import type { InteractionPayload, Principal } from "@repo/shared/wire";
import type { SessionAuthContext } from "eve/context";

export interface DiscordAuthTarget {
  /** Parent channel retained for policy decisions. */
  channelId: string;
  threadId?: string | undefined;
  /** Present only for a new user turn, not for a HITL continuation. */
  messageId?: string;
  content?: string;
  dispatchId?: string;
  /** The actual channel or thread where rendering occurs. */
  renderChannelId?: string;
  inputRequestId?: string;
  source?: "chat" | "scheduled";
  scheduleId?: string | undefined;
  occurrenceId?: string | undefined;
  approvalRequester?: InteractionPayload["approvalRequester"];
}

interface DiscordAuthMetadata {
  alexandriaRequested?: "1";
  approvalRequesterId?: string;
  approvalRequesterRole?: string;
  approvalRequesterMemberRoles?: readonly string[];
  scheduleId?: string;
  occurrenceId?: string;
  discordMessageId?: string;
  discordDispatchId?: string;
  renderChannelId?: string;
  discordInputRequestId?: string;
}

/** Keep the approver and requester distinct so a continuation cannot inherit the wrong roles. */
export function authFor(principal: Principal, target: DiscordAuthTarget): SessionAuthContext {
  const metadata: DiscordAuthMetadata = {};
  if (
    /(?:^\s*|\b(?:use|using|ask|query|search|check|consult|via|with|from|in)\s+(?:the\s+)?)alexandria\b/iu.test(
      target.content ?? "",
    )
  )
    metadata.alexandriaRequested = "1";
  const requester = target.approvalRequester;
  if (requester !== undefined) {
    metadata.approvalRequesterId = requester.userId;
    metadata.approvalRequesterRole = roleFromMemberRoles(requester.memberRoles);
    metadata.approvalRequesterMemberRoles = requester.memberRoles;
  }
  if (target.scheduleId !== undefined) metadata.scheduleId = target.scheduleId;
  if (target.occurrenceId !== undefined) metadata.occurrenceId = target.occurrenceId;
  if (target.messageId !== undefined) metadata.discordMessageId = target.messageId;
  if (target.dispatchId !== undefined) metadata.discordDispatchId = target.dispatchId;
  if (target.renderChannelId !== undefined) metadata.renderChannelId = target.renderChannelId;
  if (target.inputRequestId !== undefined) metadata.discordInputRequestId = target.inputRequestId;
  return {
    authenticator: "discord",
    principalType: "user",
    principalId: principal.userId,
    attributes: {
      role: roleFromMemberRoles(principal.memberRoles),
      memberRoles: principal.memberRoles,
      username: principal.username,
      nickname: principal.nickname,
      channelId: target.channelId,
      threadId: target.threadId ?? "",
      guildId: DISCORD_GUILD_ID,
      source: target.source ?? "chat",
      ...metadata,
    },
  };
}
