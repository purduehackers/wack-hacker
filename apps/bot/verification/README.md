# Community bot verification

The gateway and community bot use the same Discord identity. A deployment can also overlap with a previous worker. Three models check different races. **Ownership** selects which process may respond to an event. **Community** selects which generation may claim and dispatch one event or scheduled minute. **Welcome** checks screening and reminder eligibility.

Run `bun run verify` here for the bot models or at the repository root for both applications. The runtime tests require a [disposable Redis instance](../../../docs/operations/development.md).

```sh
REDIS_TEST_URL=redis://127.0.0.1:6389 bun test ./apps/bot/tests/machines ./apps/bot/tests/cutover.test.ts
```

## New member delivery

[Welcome.tla](Welcome.tla) follows a join through screening, first delivery, project discovery and a possible reminder. Posting, stopping and a prior reminder prevent a later reminder claim. The model assumes a scheduled worker eventually makes progress. Its [traces](welcome.ts) use the real bot handlers, the SQL migration and competing updates against local libSQL. They cover stopping between a forward and its controls, and the final reminder reservation. Discord acknowledgement is a separate boundary.

## Ownership of one responsibility

```mermaid
flowchart TD
    E[One responsibility from a Discord event] --> R{Event class}
    R -->|Chat or review| G[Gateway token]
    R -->|Command, workshop or ship| B[Community token]
    R -->|Unknown or autocomplete| I[Ignore]
    G --> V[Check current owner and exclusive claim]
    B --> V
    V --> A[At most one admitted call]
    H[Gateway handoff] -.-> G
    J[Bot handoff] -.-> B
```

[Ownership](Ownership.tla) starts with both leases at generation one. Either lease can move once, independently. The invariant checks the assigned consumer, call count, ignored classes and whether an old writer ever won. Progress requires eventual routing or ignoring under weak fairness.

A member can mention Wack Hacker while posting a project. The conversation and ship reaction are separate responsibilities. Each gets its own decision. Counting messages alone would incorrectly label the two handlers as a duplicate.

[The traces](ownership.ts) classify seven cases. [Runtime tests](../tests/machines/ownership.test.ts) exercise lease handoff, message intake, command dispatch and a simulated exclusive initial Discord response. A review uses the successful acknowledgement as the exclusive event. Losing one lease must leave the other usable.

## Event claims and scheduled minutes

```mermaid
stateDiagram-v2
    [*] --> tick
    tick --> skipped: Invalid or legacy slot occupied
    tick --> claimed: Reserve current and legacy keys
    claimed --> skipped: Policy or writer changed
    claimed --> executing: Recheck dispatch
    executing --> confirmed: Current writer records success
    executing --> unknown: Missing response or lost writer
    skipped --> [*]
    confirmed --> [*]
    unknown --> [*]
```

[Community](Community.tla) follows a single slot, one legacy worker and two possible generations of the bot. [The registry](models.test.ts) adds both legacy claim orders to [the scheduler traces](../tests/machines/community.ts).

1. The scheduler checks bot identity, enabled features, configuration revision, cron, minute alignment and age. The event branch covers handlers that use a shared deduplication key.
2. [The ledger](../coordination.ts) checks ownership and the production legacy key in the same atomic operation. If the legacy worker wins first, the new worker skips the occupied slot. If the bot claims first, the old worker must see the slot as taken.
3. Event coverage ends at reservation. For jobs, dispatch additionally requires a current writer and unchanged eligibility. A handoff before dispatch can withdraw work. A handoff after dispatch leaves the result uncertain if the old worker cannot confirm.
4. The trace `Claim Dispatch Handoff Unknown` illustrates why an abandoned claim cannot simply be replayed. The modeled `abandoned` fault allows a replay and must violate safety. A stored `claimed` value can survive even when a worker returns a different local outcome.

[Cutover tests](../tests/cutover.test.ts) exercise both claim orders and races in Redis. [Scheduler tests](../tests/machines/community.test.ts) connect the transition model to the handler. The shared [checker](../../../packages/verification/check.ts) requires complete finite exploration, trace agreement and counterexamples for each modeled fault and removal of fairness.

## Scope of the guarantee

The legacy and current workers must share the same Redis store and key identity for the full overlap. [Event deduplication](../framework/dedup.ts) lasts five minutes. [Schedule claims](../framework/schedules.ts) retain a local minute for 14 days, including a repeated hour at the autumn clock change. Admission checks the first 120 seconds. A longer handler can have its own execution window.

The model treats a scheduled job body as one call. A confirmed invocation can include a deliberate no-op. Inspect the relevant [community workflow](../../../docs/bot/runtime.md#clock-and-schedule-claims) for provider reservations and evidence of each downstream write.
