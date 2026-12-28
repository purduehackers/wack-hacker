/**
 * The dispatcher sends a private notice for missing commands and failed handlers.
 * The shared instrument records each outcome once and reports defects.
 */

import { InvariantViolated, messageOf, Transient } from "@repo/shared/errors";
import type { RedisClient } from "@repo/shared/redis";
import { instrument } from "@repo/shared/result/observe";
import type { Reporter } from "@repo/shared/result/observe";
import { Result } from "better-result";
import { MessageFlags } from "discord.js";
import type { AutocompleteInteraction, ChatInputCommandInteraction, Interaction } from "discord.js";

import type { HitlInteractionHandler } from "../agent/hitl/interaction.ts";
import type { WorkCardInteractionHandler } from "../agent/render/work-card-interaction.ts";
import type { SlashCommand } from "./commands.ts";
import { traceOperation } from "./observability.ts";

/**
 * Each keystroke has a unique interaction ID, so autocomplete skips the Redis claim.
 * Discord only accepts choices here. Log failures and leave the typed text intact.
 */
async function dispatchAutocomplete(
  interaction: AutocompleteInteraction,
  deps: DispatchDeps,
): Promise<void> {
  const command = deps.commands.find((entry) => entry.builder.name === interaction.commandName);
  const fill = command?.autocomplete;
  if (fill === undefined) return;

  await instrument(`interaction.autocomplete.${interaction.commandName}`, deps.reporter, () =>
    Result.tryPromise({
      try: () => fill(interaction),
      catch: (cause) => cause,
    }).then(Result.flatten),
  );
}

interface DispatchDeps {
  readonly commands: readonly SlashCommand[];
  readonly reporter: Reporter;
  readonly hitl: HitlInteractionHandler;
  readonly workCard: WorkCardInteractionHandler;
  readonly redis: RedisClient;
}

/** Best-effort user-facing failure notice. */
async function notify(interaction: ChatInputCommandInteraction, body: string): Promise<void> {
  const sent = await Result.tryPromise(async () => {
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({ content: body, flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ content: body, flags: MessageFlags.Ephemeral });
    }
  });
  if (Result.isError(sent)) {
    // Expired tokens can prevent delivery. Keep the original handler failure visible.
    console.warn("failed to deliver interaction failure notice", sent.error.cause);
  }
}

const INTERACTION_CLAIM_TTL_SECONDS = 24 * 60 * 60;

async function claimCommandInteraction(
  redis: RedisClient,
  interactionId: string,
): Promise<Result<boolean, Transient>> {
  return Result.tryPromise({
    try: async () =>
      (await redis.set(`bot:interaction:${interactionId}`, "1", {
        nx: true,
        ex: INTERACTION_CLAIM_TTL_SECONDS,
      })) === "OK",
    catch: (cause) =>
      new Transient({
        operation: "claim Discord interaction",
        detail: messageOf(cause),
      }),
  });
}

async function dispatchInteractionInSpan(
  interaction: Interaction,
  deps: DispatchDeps,
): Promise<void> {
  if (await deps.hitl(interaction)) return;
  if (await deps.workCard(interaction)) return;
  if (interaction.isButton()) {
    const [name] = interaction.customId.split(":", 1);
    const command = deps.commands.find((entry) => entry.builder.name === name);
    await command?.button?.(interaction);
    return;
  }
  if (interaction.isAutocomplete()) {
    await dispatchAutocomplete(interaction, deps);
    return;
  }
  if (!interaction.isChatInputCommand()) return;

  const claimed = await claimCommandInteraction(deps.redis, interaction.id);
  if (Result.isError(claimed)) {
    deps.reporter.emit({
      op: "interaction.claim",
      status: "error",
      errorTag: claimed.error._tag,
      errorMessage: claimed.error.message,
    });
    await notify(interaction, "The bot is temporarily unavailable. Please try again.");
    return;
  }
  if (!claimed.value) return;

  const command = deps.commands.find((entry) => entry.builder.name === interaction.commandName);

  if (command === undefined) {
    // Registered upstream but absent here — a deploy skew, which is our bug.
    deps.reporter.captureDefect(
      new InvariantViolated({
        invariant: "registered-command-exists",
        detail: `no handler for /${interaction.commandName}`,
      }),
      { op: "interaction.command" },
    );
    await notify(interaction, "That command is no longer available.");
    return;
  }

  const outcome = await instrument(
    `interaction.command.${interaction.commandName}`,
    deps.reporter,
    () =>
      Result.tryPromise({
        try: () => command.execute(interaction),
        catch: (cause) => cause,
      }).then(Result.flatten),
  );

  if (Result.isError(outcome)) {
    await notify(interaction, "Something went wrong. Please try again later.");
  }
}

/** Route approvals before commands so only command executions claim a Redis key. */
export async function dispatchInteraction(
  interaction: Interaction,
  deps: DispatchDeps,
): Promise<void> {
  return traceOperation(
    "interaction.dispatch",
    () => dispatchInteractionInSpan(interaction, deps),
    { "discord.interaction.kind": interaction.type },
  );
}
