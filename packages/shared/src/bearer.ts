/**
 * Shared-secret authentication for the two internal routes.
 *
 * The bot sends a bearer token to the agent. The agent uses a separate token
 * for the park callback. Both routes use the same comparison.
 *
 * Token length is public. For equal lengths, compare every code unit so the
 * loop never exits early at the first mismatch.
 */

/** Extracts the credential from an `Authorization: Bearer <token>` header. */
function credentialOf(header: string | undefined): string {
  if (header === undefined) return "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
}

/** True when `presented` equals `expected`, in time independent of the content. */
function secretMatches(presented: string, expected: string): boolean {
  // An unset expected secret must never authenticate anyone. Without this an
  // empty header would match an empty configured value.
  if (expected === "" || presented.length !== expected.length) return false;

  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= presented.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * True when the request carries the expected bearer.
 *
 * Callers pass `header ?? undefined` when `Headers.get` returns `null`.
 */
export function bearerMatches(header: string | undefined, expected: string): boolean {
  return secretMatches(credentialOf(header), expected);
}
