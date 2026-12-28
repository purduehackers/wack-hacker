/** @fileoverview Mirror each committed audit decision to Discord. Turso keeps the record if Discord fails. */

import { AuditDecision } from "@repo/shared/db/enums";
import { DISCORD_IDS } from "@repo/shared/discord";
import { serializeError, Transient } from "@repo/shared/errors";
import { sliceText } from "@repo/shared/text";
import { Result } from "better-result";

import { discordRest } from "../../subagents/discord/lib/client.ts";
import type { RiskLevel } from "./types.ts";

const COLORS = {
  [AuditDecision.Requested]: 0x58_65_f2,
  [AuditDecision.Approved]: 0x58_65_f2,
  [AuditDecision.Executed]: 0x57_f2_87,
  [AuditDecision.Denied]: 0xed_42_45,
  [AuditDecision.Failed]: 0xfe_e7_5c,
  [AuditDecision.Timeout]: 0xfe_e7_5c,
  [AuditDecision.PromptFailed]: 0xfe_e7_5c,
} as const satisfies Record<AuditDecision, number>;

const TITLES = {
  [AuditDecision.Requested]: "Action requested",
  [AuditDecision.Approved]: "Action approved",
  [AuditDecision.Executed]: "Action executed",
  [AuditDecision.Denied]: "Action denied",
  [AuditDecision.Failed]: "Action failed",
  [AuditDecision.Timeout]: "Approval timed out",
  [AuditDecision.PromptFailed]: "Approval undeliverable",
} as const satisfies Record<AuditDecision, string>;

export interface AuditFeedEntry {
  readonly tool: string;
  readonly risk: RiskLevel;
  readonly decision: AuditDecision;
  readonly actorId: string;
  readonly actorName: string;
  readonly role: string;
  /** Callers must redact the input before sending it to the feed. */
  readonly input: string | undefined;
}

/** Reserve space for the remaining fields under Discord's embed limit. */
const INPUT_CHARS = 1_000;

function describe(entry: AuditFeedEntry): string {
  const lines = [
    `**Tool:** \`${entry.tool}\``,
    `**Risk:** ${entry.risk}`,
    `**Actor:** <@${entry.actorId}> (\`${entry.actorName}\`, ${entry.role})`,
  ];
  if (entry.input !== undefined && entry.input !== "") {
    lines.push(`**Input:**\n\`\`\`json\n${sliceText(entry.input, INPUT_CHARS)}\n\`\`\``);
  }
  return lines.join("\n");
}

/** Report delivery failures without changing the outcome of the action. */
export async function publishAuditEntry(entry: AuditFeedEntry): Promise<void> {
  const delivery = await Result.tryPromise({
    try: async () =>
      discordRest().post(`/channels/${DISCORD_IDS.channels.AGENT_AUDIT}/messages`, {
        body: {
          embeds: [
            {
              title: TITLES[entry.decision],
              description: describe(entry),
              color: COLORS[entry.decision],
              timestamp: new Date().toISOString(),
            },
          ],
          // Show the actor without sending them a notification.
          allowed_mentions: { parse: [] },
        },
      }),
    catch: (cause) =>
      new Transient({
        operation: "publish action audit",
        detail: cause instanceof Error ? cause.name : "Discord unavailable",
      }),
  });
  if (Result.isError(delivery)) {
    console.warn(
      JSON.stringify({
        event: "audit.feed_failed",
        tool: entry.tool,
        decision: entry.decision,
        ...serializeError(delivery.error),
      }),
    );
  }
}
