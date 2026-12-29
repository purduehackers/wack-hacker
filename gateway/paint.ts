/** @fileoverview Only a final answer can become a Discord message. */
import type { MessageCreateOptions } from "discord.js";

/** Discord only enforces nonce uniqueness for a few minutes. Reconcile older attempts manually. */
export function retryable(firstAttempt: number, now: number): boolean {
  return now >= firstAttempt && now - firstAttempt < 90_000;
}

/** A long result stays complete, including any code fences and source URLs. */
export function paint(text: string, source: string, replyHere: boolean): MessageCreateOptions {
  const options: MessageCreateOptions = {
    allowedMentions: { parse: [], repliedUser: false },
    nonce: source,
    enforceNonce: true,
  };
  if (replyHere) options.reply = { messageReference: source, failIfNotExists: true };
  if (text.length <= 2000) options.content = text;
  else {
    options.content = "I put the full answer in the attached file.";
    options.files = [{ name: "wack.md", attachment: Buffer.from(text) }];
  }
  return options;
}
