/** Discord only enforces nonce uniqueness for a few minutes. Reconcile older attempts manually. */
export function retryable(firstAttempt: number, now: number): boolean {
  return now >= firstAttempt && now - firstAttempt < 90_000;
}
