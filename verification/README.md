# Bounded checks for multiplayer work

Run `bun run check:models` from the repository root. The command checks every paired TLA+ module and configuration here with the pinned TLA-ts checker. It needs no provider credentials.

| Model                  | Scope of one search                                                                                                      | Safety claim                                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Control](Control.tla) | Two gateways, one lease handoff, one source within its deduplication window, two tasks, speakers, branches and revisions | Only the current lease holder admits a source once. Stops and amendments stay bound to the requester, branch and task. Amendments also require the pinned revision.            |
| [Effect](Effect.tla)   | One privileged operation, two actors, two approval policies, two revisions and one deadline                              | Dispatch requires current grants, an eligible approver and unchanged arguments. Cancellation invalidates pending authority. Only reconciliation can settle an unknown outcome. |
| [Paint](Paint.tla)     | One message, an optional closing edit, one crash and one lost acknowledgement                                            | A retry preserves the nonce. An older snapshot cannot claim a newer revision. Only acknowledgement advances the applied revision.                                              |
| [Memory](Memory.tla)   | One claim, up to two source identities, four destination classes, one deadline and one queued disclosure                 | Every read and delivery requires live, verified evidence visible to that destination. Merging deduplicates sources and cannot grant authority.                                 |
| [Routine](Routine.tla) | One occurrence, two workers, one crash, two policy revisions and a shared budget of two posts                            | An occurrence reserves budget at most once. The send requires the routine's own grant and current relevance, policy, opt-out, cooldown and expiry checks.                      |

## What a passing run means

Each search starts from all configured initial states. The runner checks for a clean parse, a successful result, an empty queue and one expansion per distinct state. It requires the checker to start liveness analysis over the complete graph for every temporal branch and finish that analysis. Warnings, skipped checks and trace mismatches fail the run.

Each model has required [conformance traces](traces.ts) covering at least three distinct outcomes. The [XState specifications](../tests/machines) supply application phases. Each step after the initial state names its TLA+ action. This distinguishes revoking the requester's role from cancelling the turn even though both invalidate an approval. The [Discord renderer](../gateway/paint.ts) supplies actual card revisions across retries, closure and lost acknowledgements. A trace constrains only the actions and fields it records.

The gateway can retire a running task directly when it loses access. Consolidation can retire the source of a merge while the derived record still awaits review. Routine checks cover both a worker losing its lease after reserving budget and a person answering between SQL submission and the Discord send. A slow permission check can also exhaust the retry window on a claimed card before a second send.

The runner weakens one guard at a time in memory. Each change must violate `Safe` along the expected sequence of actions. For each model, removing worker fairness must produce a loop that violates `Progress`. TLC's expected warning about stuttering without fairness is allowed only for these negative checks. The repository configurations always use `Fault = "none"`.

## Assumptions and limits

- Redis admission, compare-and-swap and SQL reservations are atomic. A surviving gateway keeps its lease and sweeps pending work. The control model treats source, session and turn as a single task identity.
- The provider eventually replies or times out. An approval deadline sweep eventually runs even when nobody clicks. A stop that wins before reservation prevents dispatch. Once dispatch wins, cancelling the turn cannot erase the receipt. Unknown outcomes can remain unresolved indefinitely.
- The writer serializes dispatch per target. Discord honors a stable nonce throughout the 90-second retry window. A clock step represents crossing that boundary. The model does not simulate packet reordering inside Discord.
- A surviving worker eventually recovers an abandoned claim or records why it cannot continue. Redis preserves the routine's budget reservation across one handoff. SQL records submission before the Discord call. A final relevance check can cancel a submitted occurrence. A missing acknowledgement leaves it unknown whether the worker reached Discord.
- The clock eventually crosses finite memory deadlines. The [scheduled worker](../agent/schedules/dream.ts) eventually completes its [expiry sweep](../agent/lib/memory/dream.ts) even if the planner returns no changes. A candidate leaves the queue through consolidation, review or expiry. An unanswered review expires. Verified observations and commitments retain their deadlines. Other approved records may remain verified indefinitely. Disclosures check deadlines independently of cleanup.

These bounds cover the modeled interleavings. Run `bun run check:invariants` for the application transitions against disposable Redis and local SQL, and `bun run check:discord` for the Eve channel rehearsal. Real provider permissions, latency and availability require separate rollout checks.
