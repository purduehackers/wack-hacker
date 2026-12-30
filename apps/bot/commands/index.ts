import { commitCredential } from "../commit.ts";
import type { BotContext } from "../config.ts";
import type { SlashCommand } from "../framework/commands.ts";
import { commitCommand } from "./commit-overflow.ts";
import { ping } from "./ping.ts";

/** Keep project cards and health checks available without Eve. */
export function commands(context: BotContext): readonly SlashCommand[] {
  const { redis, config } = context;
  return [
    ping,
    commitCommand(
      redis,
      {
        reader: commitCredential(config, process.env.COMMIT_OVERFLOW_READER_SECRET),
        publisher: commitCredential(config),
      },
      config,
    ),
  ];
}
