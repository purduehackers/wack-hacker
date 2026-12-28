/**
 * @fileoverview Read the latest work card privately and restrict Stop to its exact active turn.
 * The saved projection identifies the Discord anchor that actually displayed each control.
 */
import type {
  CancellationStatus,
  ConversationStore,
  StoredRenderProjection,
  TaskControl,
} from "@repo/shared/conversations";
import { roleAtLeast, roleFromMemberRoles, UserRole } from "@repo/shared/discord";
import { type InvalidInput, NotFound, tagOf, Transient, UpstreamError } from "@repo/shared/errors";
import type { Reporter } from "@repo/shared/result/observe";
import { sliceText } from "@repo/shared/text";
import type { Principal, RenderIntent, RenderTarget } from "@repo/shared/wire";
import { Result } from "better-result";
import { ChannelType, MessageFlags, PermissionFlagsBits } from "discord.js";
import type {
  ButtonInteraction,
  Interaction,
  InteractionEditReplyOptions,
  InteractionReplyOptions,
} from "discord.js";

import type { ConversationFlow } from "../../utils/conversation/types.ts";
import { readTaskControl } from "./control-state.ts";
import { type DiscordError, toDiscordError } from "./discord-error.ts";
import { finalChunks } from "./renderer.ts";
import { parseWorkCardCustomId, publicFooter, publicResult, workCardStatus } from "./work-card.ts";

interface Access {
  readonly visible: boolean;
  readonly diagnostics: boolean;
  readonly principal?: Principal;
}

export interface WorkCardInteraction {
  readonly customId: string;
  readonly interactionId: string;
  readonly channelId: string;
  readonly guildId: string | null;
  readonly messageId: string;
  readonly defer: () => Promise<void>;
  readonly respond: (message: InteractionEditReplyOptions) => Promise<void>;
  readonly followUp: (message: InteractionReplyOptions) => Promise<void>;
  readonly access: (target: RenderTarget) => Promise<Result<Access, DiscordError>>;
}

interface WorkCardInteractionDeps {
  readonly renders: Pick<ConversationStore["renders"], "intent" | "target" | "projection">;
  readonly cancellations?: Pick<ConversationStore["cancellations"], "read">;
  readonly flow?: Pick<ConversationFlow, "cancel" | "supportsCancel">;
  readonly reporter: Reporter;
  readonly guildId: string;
}

interface Snapshot {
  readonly intent: RenderIntent;
  readonly target: RenderTarget;
  readonly projection: StoredRenderProjection;
  readonly control: TaskControl | undefined;
}

type Locator = NonNullable<ReturnType<typeof parseWorkCardCustomId>>;

const UNAVAILABLE = "This task is temporarily unavailable. Try again in a moment.";
const EXPIRED =
  "This task card has expired or been replaced. Check the latest reply in the channel.";
const DENIED = "You no longer have access to this task’s channel.";
const STOP_RESPONSE = {
  pending: "I saved your stop request and will keep trying to deliver it to this task.",
  accepted:
    "Stop requested. The card will say Cancelled only after the agent confirms it stopped. Earlier actions still apply.",
  "no-active-turn": "This task has already ended. Its final response may still be arriving.",
  stale: "This control no longer matches the active task. Use Stop on its latest card.",
  busy: "This task is processing an answer. Try Stop again on the updated card in a moment.",
  unsupported: "Stop isn’t available for this task yet.",
} satisfies Readonly<Record<CancellationStatus, string>>;

/** Discord errors can include private response bodies or webhook URLs. */
function report(reporter: Reporter, op: string, cause: unknown) {
  reporter.emit({ op, status: "error", errorTag: tagOf(cause) });
}

async function respond(interaction: WorkCardInteraction, content: string) {
  await interaction.respond({
    content,
    components: [],
    attachments: [],
    allowedMentions: { parse: [] },
    flags: MessageFlags.SuppressEmbeds,
  });
}

async function loadSnapshot(
  deps: WorkCardInteractionDeps,
  interaction: WorkCardInteraction,
  locator: Locator,
): Promise<Result<Snapshot, InvalidInput | NotFound | Transient>> {
  const [desired, destination] = await Promise.all([
    deps.renders.intent(locator.dispatchId),
    deps.renders.target(locator.dispatchId),
  ]);
  if (Result.isError(desired)) return Result.err(desired.error);
  if (Result.isError(destination)) return Result.err(destination.error);
  const intent = desired.value;
  const target = destination.value;
  const expired = new NotFound({ kind: "work card", id: locator.dispatchId });
  if (
    intent === undefined ||
    target === undefined ||
    intent.dispatchId !== locator.dispatchId ||
    target.dispatchId !== intent.dispatchId ||
    intent.continuationKey !== target.continuationKey ||
    intent.messageId !== target.messageId ||
    intent.revision < locator.revision ||
    (locator.action === "stop" && intent.revision !== locator.revision) ||
    interaction.channelId !== target.channelId
  )
    return Result.err(expired);

  const projected = await deps.renders.projection(locator.dispatchId, target.anchorMessageId);
  if (Result.isError(projected)) return Result.err(projected.error);
  const projection = projected.value;
  if (!projection.workCard || projection.anchorMessageId !== interaction.messageId)
    return Result.err(expired);
  // A pending revision can contain text that the channel has never seen.
  if (projection.appliedRevision !== intent.revision) {
    return Result.err(
      new Transient({ operation: "read work card", detail: "revision changed during render" }),
    );
  }
  const control = await readTaskControl(deps.cancellations, deps.reporter, locator.dispatchId);
  return Result.ok({ intent, target, projection, control });
}

function details(snapshot: Snapshot, diagnostics: boolean): string {
  const { intent, projection, control } = snapshot;
  const lines = [
    `**${projection.workCard?.title ?? "Your request"}**`,
    workCardStatus(intent, control),
  ];
  if (diagnostics) {
    if (intent.activity) lines.push(intent.activity);
    if (projection.subagentActivity) lines.push(projection.subagentActivity);
    lines.push(`Dispatch \`${intent.dispatchId}\``, `Session \`${intent.sessionId}\``);
    if (intent.authoredAt) lines.push(`Last update ${intent.authoredAt}`);
  }
  const footer = diagnostics ? intent.footer : publicFooter(intent.footer);
  if (footer) lines.push(footer);
  return sliceText(lines.join("\n\n"), 1_900);
}

async function stopTask(
  flow: WorkCardInteractionDeps["flow"],
  interaction: WorkCardInteraction,
  snapshot: Snapshot,
  access: Access,
): Promise<string> {
  const { principal } = access;
  const { target, intent, control } = snapshot;
  if (principal?.userId !== target.requesterUserId)
    return "Only the person who requested this task can stop it.";
  if (intent.phase !== "streaming") return STOP_RESPONSE["no-active-turn"];
  if (
    !flow ||
    control?.capability !== "exact-turn-cancel-v1" ||
    control.sessionId !== intent.sessionId ||
    control.eveTurnId !== intent.eveTurnId ||
    !(await flow.supportsCancel(intent))
  )
    return STOP_RESPONSE.unsupported;
  if (control.outcome !== undefined) return STOP_RESPONSE["no-active-turn"];
  if (control.request) return STOP_RESPONSE[control.request.status];
  const status = await flow.cancel({
    continuationKey: intent.continuationKey,
    dispatchId: intent.dispatchId,
    sessionId: intent.sessionId,
    eveTurnId: intent.eveTurnId,
    renderRevision: intent.revision,
    anchorMessageId: interaction.messageId,
    channelId: target.channelId,
    interactionId: interaction.interactionId,
    principal,
  });
  return STOP_RESPONSE[status];
}

async function fullResult(
  reporter: Reporter,
  interaction: WorkCardInteraction,
  snapshot: Snapshot,
) {
  const content = publicResult(snapshot.intent, snapshot.control);
  if (content.length <= 1_900) {
    await respond(
      interaction,
      content || "There is no response yet. The card will update as work continues.",
    );
    return;
  }
  const upload = await Result.tryPromise({
    try: () =>
      interaction.respond({
        content: "The attached file contains the complete response.",
        components: [],
        files: [{ attachment: Buffer.from(content, "utf8"), name: "wack-response.md" }],
        allowedMentions: { parse: [] },
      }),
    catch: toDiscordError("upload private work card result"),
  });
  if (Result.isOk(upload)) return;
  report(reporter, "agent.work-card.upload", upload.error);
  // Replace the same deferred reply and clear any file that Discord accepted before a timeout.
  for (const [index, chunk] of finalChunks(content).entries()) {
    if (index === 0) await respond(interaction, chunk);
    else
      await interaction.followUp({
        content: chunk,
        components: [],
        allowedMentions: { parse: [] },
        flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds,
      });
  }
}

async function dispatch(
  deps: WorkCardInteractionDeps,
  interaction: WorkCardInteraction,
  locator: Locator,
) {
  const loaded = await loadSnapshot(deps, interaction, locator);
  if (Result.isError(loaded)) {
    if (NotFound.is(loaded.error)) return respond(interaction, EXPIRED);
    report(deps.reporter, "agent.work-card.read", loaded.error);
    return respond(interaction, UNAVAILABLE);
  }
  const snapshot = loaded.value;
  const checked = await interaction.access(snapshot.target);
  if (Result.isError(checked)) {
    report(deps.reporter, "agent.work-card.access", checked.error);
    const denied = UpstreamError.is(checked.error) && [403, 404].includes(checked.error.status);
    return respond(interaction, denied ? DENIED : UNAVAILABLE);
  }
  const access = checked.value;
  if (!access.visible) return respond(interaction, DENIED);
  if (locator.action === "stop")
    return respond(interaction, await stopTask(deps.flow, interaction, snapshot, access));
  if (locator.action === "result") return fullResult(deps.reporter, interaction, snapshot);
  return respond(interaction, details(snapshot, access.diagnostics));
}

/** Acknowledge before Redis and Discord calls so the three-second interaction deadline cannot expire mid-read. */
export async function handleWorkCard(
  deps: WorkCardInteractionDeps,
  interaction: WorkCardInteraction,
) {
  const ack = await Result.tryPromise(interaction.defer);
  if (Result.isError(ack)) {
    report(deps.reporter, "agent.work-card.defer", ack.error);
    return;
  }
  const locator = parseWorkCardCustomId(interaction.customId);
  const result = await Result.tryPromise(() =>
    locator && interaction.guildId === deps.guildId
      ? dispatch(deps, interaction, locator)
      : respond(interaction, EXPIRED),
  );
  if (Result.isOk(result)) return;
  const stop = locator?.action === "stop";
  report(deps.reporter, stop ? "agent.work-card.stop" : "agent.work-card.read", result.error);
  const fallback = await Result.tryPromise(() =>
    respond(
      interaction,
      stop ? "I couldn't confirm the stop request. Check this task’s latest card." : UNAVAILABLE,
    ),
  );
  if (Result.isError(fallback)) report(deps.reporter, "agent.work-card.reply", fallback.error);
}

const READ = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;

async function currentAccess(
  interaction: ButtonInteraction,
  target: RenderTarget,
): Promise<Result<Access, DiscordError>> {
  const guild = interaction.guild;
  const denied = { visible: false, diagnostics: false };
  if (!guild || !interaction.memberPermissions?.has(READ)) return Result.ok(denied);
  return Result.tryPromise({
    try: async (): Promise<Access> => {
      const [member, channel] = await Promise.all([
        guild.members.fetch({ user: interaction.user.id, force: true }),
        guild.channels.fetch(target.channelId, { force: true }),
      ]);
      if (!channel || channel.id !== target.channelId || member.id !== interaction.user.id)
        return denied;
      if (channel.isThread()) {
        if (channel.id !== target.authThreadId || channel.parentId !== target.authChannelId)
          return denied;
        // Discord threads inherit their parent's overwrites. Refresh the parent before checking access.
        const parent = await guild.channels.fetch(target.authChannelId, { force: true });
        if (!parent || parent.id !== channel.parentId || !parent.permissionsFor(member)?.has(READ))
          return denied;
        if (
          channel.type === ChannelType.PrivateThread &&
          (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageThreads) ||
            !parent.permissionsFor(member)?.has(PermissionFlagsBits.ManageThreads))
        ) {
          const membership = await channel.members.fetch({ member: member.id, force: true });
          if (membership.id !== member.id) return denied;
        }
      } else if (
        target.authThreadId ||
        target.authChannelId !== channel.id ||
        !channel.permissionsFor(member)?.has(READ)
      )
        return denied;
      const roles = [...member.roles.cache.keys()].filter((id) => id !== guild.id);
      return {
        visible: true,
        principal: {
          userId: member.id,
          username: member.user.username,
          nickname: member.displayName,
          memberRoles: roles,
        },
        diagnostics:
          member.id === target.requesterUserId ||
          roleAtLeast(roleFromMemberRoles(roles), UserRole.Organizer),
      };
    },
    catch: toDiscordError("refresh work card permissions"),
  });
}

/** Keep every result and diagnostic in the private interaction, including overflow messages. */
export function createWorkCardInteractionHandler(deps: WorkCardInteractionDeps) {
  return async (interaction: Interaction): Promise<boolean> => {
    if (!interaction.isButton() || !interaction.customId.startsWith("wack-work:")) return false;
    await handleWorkCard(deps, {
      customId: interaction.customId,
      interactionId: interaction.id,
      channelId: interaction.channelId,
      guildId: interaction.guildId,
      messageId: interaction.message.id,
      defer: async () => {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      },
      respond: async (message) => {
        await interaction.editReply(message);
      },
      followUp: async (message) => {
        await interaction.followUp(message);
      },
      access: (target) => currentAccess(interaction, target),
    });
    return true;
  };
}

export type WorkCardInteractionHandler = ReturnType<typeof createWorkCardInteractionHandler>;
