# Agent verification

A model asks which outcomes are reachable when actions race. For example, can a replacement gateway dispatch an already accepted write after the first gateway crashes? Each TLA+ module selects a small set of actors, transitions and failure cases. TypeScript traces connect selected transitions to the implementation.

Run `bun run verify` here for the agent or from the repository root for both suites. Run `bun test` from the root with a [disposable Redis instance](../../../docs/operations/development.md) to exercise the runtime alongside the models.

## How each model runs

```mermaid
flowchart TD
    A[Model registry] --> F[Check modules, configs and fault lists]
    F --> E[Explore graph with faults disabled]
    E --> S[Check Safe at every state]
    E --> P[Check Progress on the full graph]
    S --> R[Replay labeled conformance traces]
    P --> R
    R --> M[Enable one fault at a time]
    M --> W[Require the expected Safe violation]
    W --> U[Remove weak fairness]
    U --> L[Require a loop violating Progress]
```

[The registry](models.test.ts) maps modules to traces, expected outcomes, required action sequences and counterexample suffixes. [The shared runner](../../../packages/verification/check.ts) executes one search at a time with one worker and a fixed seed.

```text
SPECIFICATION Spec
INVARIANT Safe
PROPERTY Progress
CONSTANT Fault = "none"
```

- **Safety** checks what must hold at each reachable state. A clean baseline needs a successful parse, an empty search queue and one expansion per distinct state. The checker must finish temporal analysis.
- **Progress** specifies what must eventually happen given the model's fairness assumptions. A worker that always remains eligible eventually runs. Some models permit a terminal unknown result. Progress does not require a human to approve or a provider to deliver.
- **Conformance** checks each observed phase and selected fields against an allowed transition. The path must name every action after the initial state. Coverage lists specify ordered final phases with at least three distinct outcomes. Required suffixes distinguish different causes of the same outcome.
- **Fault cases** change one guard in memory and demand the corresponding safety violation along the expected actions. A second negative check selects `Unfair` and requires a loop violating `Progress`. The only allowed warning for that case concerns indefinite stuttering.

## Conversation and authorization

| Module                   | Bounded scenario                                                                           | Property checked                                                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Control](Control.tla)   | Two writers, one handoff, one source, competing tasks, speakers, branches and revisions    | Admission belongs to the live lease. A pinned correction needs the right owner and turn. A lookup report can appear once for a confirmed [active task](../../../docs/agent/multiplayer.md).          |
| [Question](Question.tla) | One delivered prompt, competing replies, a possible approval and loss of acknowledgement   | [Trace the reservation](question.ts) from requester, prompt and destination through expiry, supersession or accepted answer. A retry relies on Eve honoring the original idempotency key.            |
| [Access](Access.tla)     | Public or internal evidence, requester role, room widening and revocation                  | [Access traces](access.ts) exercise investigation and disclosure separately. The current organizer role governs internal evidence in this model. A room label cannot grant or remove that role.      |
| [Resource](Resource.tla) | Four roles and four resource types, owner mismatch, channel movement and role loss         | [Resource traces](resource.ts) check target eligibility, admin review and current team access at dispatch. Moving the conversation cannot erase a provider success.                                  |
| [Effect](Effect.tla)     | One operation, two reviewers, three risk classes, two revisions, expiry and one crash      | [Approval and receipt traces](traces.ts) bind the decision to exact arguments. A competing cancellation can win before reservation. After settlement the worker resumes Eve using the stored result. |
| [Paint](Paint.tla)       | One card, a possible closing edit, two writers, lost acknowledgement and deadline crossing | [Card rendering](../gateway/paint.ts) preserves nonce and revision. A stale writer cannot acknowledge a new revision. A delayed retry may exhaust the send window.                                   |

### Walkthrough of a crash after settlement

```mermaid
sequenceDiagram
    participant H as Reviewer
    participant W as Worker
    participant S as SQL
    participant P as Provider
    participant E as Eve
    H->>W: Approve current revision
    W->>S: Dispatch reservation
    W->>P: Perform one write
    P-->>W: Acknowledgement
    W->>S: Settle confirmed receipt
    Note over W,S: Crash before Eve receives result
    W->>S: Replacement reads settled operation
    W->>W: Recheck requester, reviewer and destination
    W->>E: Resume with stored outcome if eligible
```

The registry requires the suffix `Approve Dispatch Settle Crash Resume`. Its `retry` fault must instead expose an unsafe second `Dispatch` after the crash. Losing access during recovery can prevent resumption while preserving the receipt. An ambiguous acknowledgement takes the unknown path and needs [reconciliation](../../../docs/agent/actions.md).

## Retained state and scheduled work

| Module                       | Bounded scenario                                                                                  | Property checked                                                                                                                                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Memory](Memory.tla)         | A claim, two evidence identities, four destinations, a deadline and queued disclosure             | Merging deduplicates evidence. Expiry and revocation can stop a queued disclosure. The [memory worker](../lib/memory/dream.ts) can expire unreviewed candidates even without a useful plan.                |
| [Disclosure](Disclosure.tla) | Two revocable sources, sibling project or cross-room lookup, changed sharing or disputed revision | [Trace source checks](disclosure.ts) for the exact verified revision at delivery. Sibling sharing needs parent scope. Cross-room sharing needs equivalent organizer audiences and an eligible record type. |
| [Native](Native.tla)         | Two callers, one computer, one write and a lost snapshot or role change                           | [Native traces](native.ts) exercise SQL reservations, computer generation, receipt recovery and file checks. A successful write requires its snapshot. An uncertain write blocks repetition.               |
| [Routine](Routine.tla)       | One occurrence, two workers, two revisions, one crash and a two-post budget                       | A replacement inherits a budget reservation. SQL submission precedes the Discord call. A human reply can cancel the post in between. An uncertain submission cannot replay.                                |
| [Trigger](Trigger.tla)       | A calendar signal or question, commitment or reminder with up to two intervening changes          | [Trigger traces](trigger.ts) recheck plan, owner, destination, source and schedule. A question never grants the routine the speaker's authority.                                                           |

## Reviewing a change

1. Find the owning model and its [runtime state machine](../tests/machines/) or dedicated trace file. Identify the exact decision being changed.
2. Add or update a labeled path that reaches the relevant branch. Include the race that changes the outcome. Update the coverage list and required action suffixes where appropriate.
3. For a new guard, add its modeled fault and a witness showing how the invariant fails when the guard is absent. Run the baseline, fault cases and associated application tests.
4. Read the first failing action sequence. A trace mismatch can indicate stale projections, changed runtime behavior or a missing transition. Confirm which one changed before altering the model.

The searches assume atomic Redis and SQL operations, finite deadlines, eventual recovery by an eligible worker and the modeled provider responses. A successful search covers the bounded graph and the fields projected by its traces. Unbounded workloads, arbitrary native programs, provider authorization, network behavior and real Discord nonce handling require separate evidence.
