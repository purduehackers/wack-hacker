/**
 * @fileoverview Validate Discord interactions against the current render.
 * Only Eve can settle a request. The bot confirms submission privately.
 */

import type { ConversationStore } from "@repo/shared/conversations";
import { roleAtLeast, roleFromMemberRoles, UserRole } from "@repo/shared/discord";
import { messageOf, tagOf } from "@repo/shared/errors";
import type { Reporter } from "@repo/shared/result/observe";
import { sliceText } from "@repo/shared/text";
import type {
  AuthorizationChallenge,
  InteractionPayload,
  Principal,
  RenderAuthorization,
  RenderInputRequest,
  RenderTarget,
} from "@repo/shared/wire";
import { Result, TaggedError } from "better-result";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import type { GuildMember, Interaction } from "discord.js";

import { activeTraceparent } from "../../framework/observability.ts";
import type { ConversationFlow } from "../../utils/conversation/index.ts";
import { toDiscordError } from "../render/discord-error.ts";
import { modalCustomId, parseLocator, permissionText } from "./components.ts";
import type { HitlLocator } from "./components.ts";

const ANSWER_FIELD_ID = "answer";
type InputLocator = Extract<HitlLocator, { readonly kind: "input" }>;

interface HitlInteractionDeps {
  readonly flow: Pick<ConversationFlow, "answer">;
  readonly renders: Pick<ConversationStore["renders"], "intent" | "target" | "projection">;
  readonly challenges: Pick<ConversationStore["authorizationChallenges"], "challenge">;
  readonly reporter: Reporter;
  readonly guildId: string;
}

function report(deps: HitlInteractionDeps, operation: string, error: unknown): void {
  deps.reporter.emit({
    op: operation,
    status: "error",
    errorTag: tagOf(error),
    errorMessage: messageOf(error),
  });
}

function memberRoles(member: GuildMember | undefined, guildId: string): string[] {
  return [...(member?.roles.cache.keys() ?? [])].filter((roleId) => roleId !== guildId);
}

async function fetchMember(interaction: Interaction, userId: string, force: boolean) {
  const result = await Result.tryPromise({
    try: async () => interaction.guild?.members.fetch({ user: userId, force }),
    catch: toDiscordError("fetch member roles for an agent request"),
  });
  // Missing membership never grants a role.
  return result.unwrapOr(undefined);
}

async function principalOf(
  interaction: Interaction,
  guildId: string,
  refresh: boolean,
): Promise<Principal> {
  const member = await fetchMember(interaction, interaction.user.id, refresh);
  return {
    userId: interaction.user.id,
    username: interaction.user.username,
    nickname: member?.displayName ?? interaction.user.username,
    memberRoles: memberRoles(member, guildId),
  };
}

async function ephemeral(interaction: Interaction, content: string): Promise<void> {
  if (!interaction.isRepliable()) return;
  await interaction.editReply({ content, components: [], allowedMentions: { parse: [] } });
}

function modalFor(locator: InputLocator): ModalBuilder {
  const input = new TextInputBuilder()
    .setCustomId(ANSWER_FIELD_ID)
    .setLabel("Your answer")
    .setStyle(TextInputStyle.Paragraph)
    .setMinLength(1)
    .setMaxLength(4_000)
    .setRequired(true);
  return new ModalBuilder()
    .setCustomId(modalCustomId(locator))
    .setTitle("Answer the agent")
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
}

function isExpired(challenge: AuthorizationChallenge): boolean {
  if (challenge.expiresAt === undefined) return false;
  const expiresAt = Date.parse(challenge.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt <= Date.now();
}

async function revealAuthorization(
  interaction: Interaction,
  authorization: RenderAuthorization,
  challenge: AuthorizationChallenge,
): Promise<void> {
  if (isExpired(challenge)) {
    await ephemeral(interaction, "This authorization challenge has expired.");
    return;
  }

  const name = authorization.displayName ?? authorization.name;
  const sections = [`Connect **${sliceText(name, 128)}** to continue.`];
  if (challenge.userCode !== undefined) {
    sections.push(`Code: \`${challenge.userCode.replaceAll("`", "")}\``);
  }
  if (challenge.expiresAt !== undefined) sections.push(`Expires: ${challenge.expiresAt}`);
  if (challenge.instructions !== undefined) sections.push(challenge.instructions);
  if (challenge.description !== "") sections.push(challenge.description);

  const components =
    challenge.url === undefined
      ? []
      : [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setStyle(ButtonStyle.Link)
              .setLabel(sliceText(`Open ${name}`, 80))
              .setURL(challenge.url),
          ),
        ];
  if (!interaction.isRepliable()) return;
  await interaction.editReply({
    content: sliceText(sections.join("\n\n"), 1_900),
    components,
    allowedMentions: { parse: [] },
  });
}

class InputRejected extends TaggedError("InputRejected")<{ message: string }> {}

function rejectInput(message: string) {
  return Result.err(new InputRejected({ message }));
}

type Answer = { readonly freeform: string } | { readonly optionId: string };

function submittedAnswer(
  interaction: Interaction,
  locator: InputLocator,
  request: RenderInputRequest,
): Result<Answer, InputRejected> {
  const invalid = "That answer is not valid for this request.";
  const options = request.options ?? [];
  if (locator.action === "modal" && interaction.isModalSubmit()) {
    if (request.kind !== "question" || (!request.allowFreeform && options.length > 0)) {
      return rejectInput(invalid);
    }
    const freeform = interaction.fields.getTextInputValue(ANSWER_FIELD_ID).trim();
    return freeform === "" ? rejectInput(invalid) : Result.ok({ freeform });
  }

  let index = locator.index;
  if (index === undefined) return rejectInput(invalid);
  if (locator.action === "select" && interaction.isStringSelectMenu()) {
    if (interaction.values.length !== 1) return rejectInput(invalid);
    const match = /^o(\d+)$/u.exec(interaction.values[0] ?? "");
    const selected = Number(match?.[1]);
    if (!Number.isSafeInteger(selected) || selected < index || selected >= index + 25) {
      return rejectInput(invalid);
    }
    index = selected;
  } else if (locator.action !== "option" || !interaction.isButton()) {
    return rejectInput(invalid);
  }
  const optionId = options[index]?.id;
  return optionId === undefined ? rejectInput(invalid) : Result.ok({ optionId });
}

interface LoadedInput {
  readonly request: RenderInputRequest;
  readonly continuationKey: string;
  readonly authChannelId: string;
  readonly authThreadId: string | undefined;
  readonly principal: Principal;
  readonly approvalRequester: InteractionPayload["approvalRequester"];
}

/** Recheck both roles because the requester may have lost access since opening the request. */
async function resolveApprover(
  deps: HitlInteractionDeps,
  interaction: Interaction,
  request: RenderInputRequest,
  target: RenderTarget,
  principal: Principal,
): Promise<Result<LoadedInput["approvalRequester"], InputRejected>> {
  if (request.approvalMode === "second-party") {
    const minimum = request.approverMinRole === "admin" ? UserRole.Admin : UserRole.Organizer;
    const requesterMember = await fetchMember(interaction, target.requesterUserId, true);
    const requesterRoles = memberRoles(requesterMember, deps.guildId);
    if (!roleAtLeast(roleFromMemberRoles(requesterRoles), minimum)) {
      return rejectInput("The requester is no longer authorized for this action.");
    }
    if (
      interaction.user.id === target.requesterUserId ||
      !roleAtLeast(roleFromMemberRoles(principal.memberRoles), minimum)
    ) {
      return rejectInput(`A different ${minimum} must answer this approval request.`);
    }
    return Result.ok({ userId: target.requesterUserId, memberRoles: requesterRoles });
  }

  if (
    interaction.user.id !== target.requesterUserId ||
    interaction.user.id !== request.recipientUserId
  ) {
    return rejectInput("Only the person who started this turn can answer this request.");
  }
  return Result.ok(undefined);
}

/** Reject clicks on superseded messages even when the underlying question stays open. */
async function checkSourceMessage(
  deps: HitlInteractionDeps,
  interaction: Interaction,
  locator: InputLocator,
  target: RenderTarget,
): Promise<Result<undefined, InputRejected>> {
  if (!interaction.isMessageComponent()) return Result.ok(undefined);

  const projection = await deps.renders.projection(locator.dispatchId, target.anchorMessageId);
  if (Result.isError(projection)) {
    report(deps, "agent.hitl.decode-projection", projection.error);
    return rejectInput("This input request is temporarily unavailable.");
  }
  // Older renders put the controls on the anchor message.
  const carrier = projection.value.hitlMessageId ?? projection.value.anchorMessageId;
  return carrier === interaction.message.id
    ? Result.ok(undefined)
    : rejectInput("This input request is no longer active.");
}

async function loadInput(
  deps: HitlInteractionDeps,
  interaction: Interaction,
  locator: InputLocator,
): Promise<Result<LoadedInput, InputRejected>> {
  const [intentResult, targetResult] = await Promise.all([
    deps.renders.intent(locator.dispatchId),
    deps.renders.target(locator.dispatchId),
  ]);
  if (Result.isError(intentResult)) {
    report(deps, "agent.hitl.decode-intent", intentResult.error);
    return rejectInput("This input request is temporarily unavailable.");
  }
  if (Result.isError(targetResult)) {
    report(deps, "agent.hitl.decode-target", targetResult.error);
    return rejectInput("This input request is temporarily unavailable.");
  }
  const intent = intentResult.value;
  const target = targetResult.value;
  if (
    intent === undefined ||
    target === undefined ||
    intent.phase !== "streaming" ||
    intent.dispatchId !== target.dispatchId ||
    intent.continuationKey !== target.continuationKey ||
    intent.revision !== locator.revision
  ) {
    return rejectInput("This input request is stale or has already been handled.");
  }
  const request = intent.inputRequests?.[locator.requestIndex];
  if (request === undefined) {
    return rejectInput("This input request is stale or has already been handled.");
  }
  if (interaction.guildId !== deps.guildId || interaction.channelId !== target.channelId) {
    return rejectInput("This input request is not valid in this channel.");
  }

  const principal = await principalOf(
    interaction,
    deps.guildId,
    request.approvalMode === "second-party",
  );
  const approver = await resolveApprover(deps, interaction, request, target, principal);
  if (Result.isError(approver)) return approver;
  const source = await checkSourceMessage(deps, interaction, locator, target);
  if (Result.isError(source)) return source;
  return Result.ok({
    request,
    continuationKey: intent.continuationKey,
    authChannelId: target.authChannelId,
    authThreadId: target.authThreadId,
    principal,
    approvalRequester: approver.value,
  });
}

async function handleInput(
  deps: HitlInteractionDeps,
  interaction: Interaction,
  locator: InputLocator,
): Promise<void> {
  const outcome = await loadInput(deps, interaction, locator);
  if (Result.isError(outcome)) {
    await ephemeral(interaction, outcome.error.message);
    return;
  }

  const loaded = outcome.value;
  const { request } = loaded;
  const answer = submittedAnswer(interaction, locator, request);
  if (Result.isError(answer)) {
    await ephemeral(interaction, answer.error.message);
    return;
  }

  const traceparent = activeTraceparent();
  const answered = await deps.flow.answer({
    claim: {
      dispatchId: locator.dispatchId,
      continuationKey: loaded.continuationKey,
      revision: locator.revision,
      requestIndex: locator.requestIndex,
      requestId: request.requestId,
      recipientUserId: request.recipientUserId,
      interactionId: interaction.id,
      receipt:
        request.kind === "tool-approval" && "optionId" in answer.value
          ? {
              prompt: permissionText(request),
              approved: answer.value.optionId === "approve",
              userId: interaction.user.id,
            }
          : undefined,
    },
    payload: {
      continuationKey: loaded.continuationKey,
      interactionId: interaction.id,
      dispatchId: locator.dispatchId,
      renderRevision: locator.revision,
      requestId: request.requestId,
      authChannelId: loaded.authChannelId,
      authThreadId: loaded.authThreadId,
      ...answer.value,
      principal: loaded.principal,
      approvalRequester: loaded.approvalRequester,
      traceparent,
    },
  });
  if (answered.status === "taken" || answered.status === "stale") {
    await ephemeral(
      interaction,
      answered.status === "taken"
        ? "An answer is already being processed for this request."
        : "This input request is stale or has already been handled.",
    );
    return;
  }
  if (answered.status === "failed") {
    report(deps, "agent.hitl.forward", answered.error);
    await ephemeral(
      interaction,
      "I couldn't confirm whether that answer was received, so this request is paused safely.",
    );
    return;
  }
  // Eve can reject the submission and refresh the controls before the HTTP receipt arrives.
  // Let the renderer own the public message in either order.
  await ephemeral(interaction, "Response submitted.");
}

async function handleAuthorization(
  deps: HitlInteractionDeps,
  interaction: Interaction,
  locator: Extract<HitlLocator, { readonly kind: "authorization" }>,
): Promise<void> {
  const [intentResult, targetResult] = await Promise.all([
    deps.renders.intent(locator.dispatchId),
    deps.renders.target(locator.dispatchId),
  ]);
  if (Result.isError(intentResult)) {
    report(deps, "agent.hitl.decode-authorization-intent", intentResult.error);
    await ephemeral(interaction, "This authorization challenge is temporarily unavailable.");
    return;
  }
  if (Result.isError(targetResult)) {
    report(deps, "agent.hitl.decode-authorization-target", targetResult.error);
    await ephemeral(interaction, "This authorization challenge is temporarily unavailable.");
    return;
  }
  const intent = intentResult.value;
  const target = targetResult.value;
  const authorization = intent?.authorizations?.[locator.authorizationIndex];
  if (
    intent === undefined ||
    target === undefined ||
    intent.phase !== "streaming" ||
    intent.revision !== locator.revision ||
    intent.dispatchId !== target.dispatchId ||
    intent.continuationKey !== target.continuationKey ||
    authorization === undefined
  ) {
    await ephemeral(interaction, "This authorization challenge has expired or completed.");
    return;
  }
  if (
    interaction.guildId !== deps.guildId ||
    interaction.channelId !== target.channelId ||
    interaction.user.id !== target.requesterUserId ||
    interaction.user.id !== authorization.recipientUserId ||
    !interaction.isMessageComponent()
  ) {
    await ephemeral(interaction, "Only the person who started this turn can open this connection.");
    return;
  }
  const projection = await deps.renders.projection(locator.dispatchId, target.anchorMessageId);
  if (Result.isError(projection)) {
    report(deps, "agent.hitl.decode-authorization-projection", projection.error);
    await ephemeral(interaction, "This authorization challenge is temporarily unavailable.");
    return;
  }
  // Older renders put the controls on the anchor message.
  const carrier = projection.value.hitlMessageId ?? projection.value.anchorMessageId;
  if (carrier !== interaction.message.id) {
    await ephemeral(interaction, "This authorization challenge is no longer active.");
    return;
  }
  const challenge = await deps.challenges.challenge(locator.dispatchId, authorization.id);
  if (Result.isError(challenge)) {
    report(deps, "agent.hitl.decode-authorization-challenge", challenge.error);
    await ephemeral(interaction, "This authorization challenge is temporarily unavailable.");
    return;
  }
  if (challenge.value === undefined) {
    await ephemeral(interaction, "This authorization challenge has expired or completed.");
    return;
  }
  await revealAuthorization(interaction, authorization, challenge.value);
}

/** Handle only our own controls so the dispatcher can route other interactions. */
export function createHitlInteractionHandler(deps: HitlInteractionDeps) {
  return async (interaction: Interaction): Promise<boolean> => {
    const customId =
      interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()
        ? interaction.customId
        : undefined;
    if (customId === undefined || !customId.startsWith("eve-hitl:")) return false;
    const locator = parseLocator(customId);

    const handled = await Result.tryPromise({
      try: async () => {
        if (
          Result.isOk(locator) &&
          locator.value.kind === "input" &&
          locator.value.action === "freeform" &&
          interaction.isButton()
        ) {
          await interaction.showModal(modalFor(locator.value));
          return;
        }

        if (!interaction.isRepliable()) return;
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (Result.isError(locator)) {
          await ephemeral(interaction, "This agent control is malformed or no longer supported.");
          return;
        }
        if (locator.value.kind === "authorization") {
          await handleAuthorization(deps, interaction, locator.value);
        } else {
          await handleInput(deps, interaction, locator.value);
        }
      },
      catch: toDiscordError("handle agent interaction"),
    });
    if (Result.isError(handled)) {
      report(deps, "agent.hitl.handle", handled.error);
      if (interaction.isRepliable() && interaction.deferred) {
        const notified = await Result.tryPromise({
          try: () => ephemeral(interaction, "This request is temporarily unavailable."),
          catch: toDiscordError("send interaction error"),
        });
        if (Result.isError(notified)) report(deps, "agent.hitl.notify", notified.error);
      }
    }
    return true;
  };
}

export type HitlInteractionHandler = ReturnType<typeof createHitlInteractionHandler>;
