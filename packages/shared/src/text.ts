/**
 * @fileoverview Split transcriptions and agent replies into Discord messages.
 *
 * Prefer paragraphs, then sentences, line breaks and spaces. Cut inside a
 * word only when the entire span lacks a natural break.
 */

import { panic } from "better-result";

/** Reserve 100 characters of Discord's 2,000-character limit for a footer. */
const DEFAULT_MAX_CHARS = 1_900;

const SENTENCE_ENDINGS = [". ", "! ", "? "] as const;

/** Takes a UTF-16 prefix without leaving an unmatched high surrogate. */
export function sliceText(value: string, length: number): string {
  let sliced = value.slice(0, length);
  const last = sliced.charCodeAt(sliced.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) sliced = sliced.slice(0, -1);
  return sliced;
}

/** Fall back to a hard cut at the limit for long URLs and other unbroken text. */
function bestBreak(text: string, limit: number): number {
  const paragraph = text.lastIndexOf("\n\n", limit);
  if (paragraph > 0) return paragraph + 2;

  const sentence = Math.max(
    ...SENTENCE_ENDINGS.map((ending) => text.lastIndexOf(ending, limit - 1)),
  );
  if (sentence > 0) return sentence + 2;

  const newline = text.lastIndexOf("\n", limit);
  if (newline > 0) return newline + 1;

  const word = text.lastIndexOf(" ", limit);
  return word > 0 ? word + 1 : limit;
}

/**
 * Splits into chunks of at most `maxChars`.
 *
 * Empty text yields a single empty string. Reject a budget that cannot fit
 * a whole code point instead of splitting a surrogate pair or looping forever.
 */
export function splitText(text: string, maxChars: number = DEFAULT_MAX_CHARS): string[] {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1)
    return panic("Chunk size must be a positive integer");
  if (text.length <= maxChars) return [text];

  const chunks: string[] = [];
  let rest = text;

  while (rest.length > maxChars) {
    let cut = bestBreak(rest, maxChars);
    const previous = rest.charCodeAt(cut - 1);
    const following = rest.charCodeAt(cut);
    // Never split a UTF-16 surrogate pair during the last-resort hard cut.
    if (previous >= 0xd800 && previous <= 0xdbff && following >= 0xdc00 && following <= 0xdfff)
      cut--;
    if (cut === 0) return panic("Chunk size cannot fit this code point");
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut);
  }

  if (rest !== "") chunks.push(rest);
  return chunks.length === 0 ? [""] : chunks;
}

/**
 * Count the footer toward the final chunk's limit so Discord accepts
 * the entire message.
 */
export function splitWithFooter(
  text: string,
  footer: string,
  maxChars: number = DEFAULT_MAX_CHARS,
): string[] {
  if (footer === "") return splitText(text, maxChars);

  const chunks = splitText(text, maxChars);
  const last = chunks.at(-1) ?? "";

  if (last.length + footer.length <= maxChars) {
    chunks[chunks.length - 1] = last + footer;
    return chunks;
  }

  // A separate footer avoids a zero budget or splitting the tail's surrogate pairs.
  const available = maxChars - footer.length;
  if (available < 2) {
    const body = text === "" ? [] : chunks;
    return [...body, ...splitText(footer, maxChars)];
  }
  const resplit = splitText(last, available);
  resplit[resplit.length - 1] = (resplit.at(-1) ?? "") + footer;
  return [...chunks.slice(0, -1), ...resplit];
}
