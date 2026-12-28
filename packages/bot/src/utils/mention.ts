/**
 * Only direct requests and thread replies should start agent turns in a busy channel.
 */

import type { Message } from "discord.js";

/** Discord also accepts the older nickname form of a mention. */
function leadingMention(content: string, botUserId: string) {
  return [`<@${botUserId}>`, `<@!${botUserId}>`].find((token) => content.startsWith(token));
}

/** Require Discord to confirm a real ping because plain text can imitate a mention. */
export function isBotMention(message: Message, botUserId: string): boolean {
  return (
    message.mentions.users.has(botUserId) &&
    leadingMention(message.content, botUserId) !== undefined
  );
}

/**
 * True when a *thread* message replies to something the bot said.
 *
 * The thread scope is what distinguishes continuing a conversation with the bot
 * from quoting the bot at someone else in a busy channel.
 */
export function isReplyToBot(message: Message, botUserId: string): boolean {
  if (!message.channel.isThread()) return false;
  return message.reference !== undefined && message.mentions.repliedUser?.id === botUserId;
}

/** Removes the leading bot mention, leaving the actual request. */
export function stripBotMention(content: string, botUserId: string): string {
  const token = leadingMention(content, botUserId);
  return token ? content.slice(token.length).trim() : content;
}
