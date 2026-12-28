import { postTextWithoutUrls } from "./post-content.ts";

const WORD_PATTERN = /\p{L}/u;
const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "word" });

export type ShipPostIssue = "attachment-only" | "short-explanation";

function hasExplanation(content: string): boolean {
  let words = 0;
  for (const part of WORD_SEGMENTER.segment(postTextWithoutUrls(content))) {
    if (part.isWordLike && WORD_PATTERN.test(part.segment)) words++;
    if (words > 5) return true;
  }
  return false;
}

const checks = [
  { issue: "attachment-only", matches: (content: string) => content.trim() === "" },
  { issue: "short-explanation", matches: (content: string) => !hasExplanation(content) },
] as const;

/** Prefer the missing-text notice over the six-word requirement for empty posts. */
export function shipPostIssue(content: string): ShipPostIssue | undefined {
  return checks.find((check) => check.matches(content))?.issue;
}
