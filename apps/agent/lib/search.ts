/** @fileoverview Bounded public Exa research for the Discord router and Eve. */

import { Result } from "better-result";
import { z } from "zod";
export const exa = {
  numResults: 5,
  contents: { text: false, highlights: { maxCharacters: 500 }, subpages: 0 },
};

const sensitive =
  /<@[!&]?\d+>|[\w.+-]+@[\w.-]+\.\w+|https?:\/\/[^\s/]+@|\bbearer\s+[\w.~+/-]{12,}|\b(?:[\w-]*(?:token|password|secret|signature)|api[_ -]?key|sig|auth)\s*[:=]\s*\S|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}|-----BEGIN [\w ]*PRIVATE KEY-----/iu;
export const publicUrl = z
  .url({ protocol: /^https?$/u })
  .max(1500)
  .refine((url) => {
    const link = URL.parse(url);
    return !!link && !link.username && !link.password;
  });
const result = z.object({
  title: z.string().max(300),
  url: z.string(),
  highlights: z.array(z.string()).optional(),
});
/** Proactive requests already have a search query. Send only that query to Exa. */
export async function searchWeb(query: string, signal: AbortSignal) {
  const token = process.env.EXA_API_KEY?.trim();
  if (!token || !publicQuery(query)) return { results: [] };
  const response = await Result.tryPromise(async (): Promise<unknown> => {
    const result = await fetch("https://api.exa.ai/search", {
      method: "POST",
      headers: { "x-api-key": token, "content-type": "application/json" },
      body: JSON.stringify({ query, ...exa }),
      signal,
    });
    if (!result.ok) return { results: [] };
    return result.json();
  });
  return response.unwrapOr({ results: [] });
}

/** Check the entire public query or objective for credentials and personal identifiers. */
export function publicQuery(text: unknown) {
  return z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) =>
        !sensitive.test(value) &&
        !Object.entries(process.env).some(
          ([name, secret]) =>
            /(?:TOKEN|SECRET|PASSWORD|KEY)$/u.test(name) &&
            secret &&
            secret.length >= 8 &&
            value.includes(secret),
        ),
    )
    .safeParse(text).data;
}
/** Keep validated public source references. */
export function searchEvidence(output: unknown) {
  const sources = z.object({ results: z.array(result) }).safeParse(output).data;
  const evidence = sources?.results.slice(0, exa.numResults).flatMap((hit) => {
    return publicUrl.safeParse(hit.url).success
      ? [{ title: hit.title, url: hit.url, excerpt: hit.highlights?.join(" ").slice(0, 500) ?? "" }]
      : [];
  });

  return evidence ?? [];
}
