# Eve sessions, controls and questions

The gateway owns the Discord exchange. Eve owns the durable sequence of model runs, tool calls, interactions and replies. A **session** is the history at one address. A **turn** is one request inside that session. A turn can span several model runs and wait for user input.

## Admission and polling

```mermaid
sequenceDiagram
    participant G as Gateway
    participant C as Ingress
    participant S as Session
    participant H as Harness
    participant T as Tools
    G->>C: Start scoped request
    C->>C: Check bearer and parse operation
    C->>S: Check open interactions
    C->>S: Queue by source ID
    C-->>G: pending with session ID
    S->>H: Prepare next model request
    H->>H: Refresh context
    H-->>S: Scoped context and messages
    S->>T: Invoke eligible tools
    T-->>S: Return or pause
    loop While pending
        G->>C: read by session and source
        C->>S: Read finite event stream
        C-->>G: Progress, interaction or terminal result
    end
```

1. [contact](../../apps/agent/gateway/work.ts) resolves `discord` against `EVE_SERVICE_URL`. It sends JSON with a bearer secret, rejects redirects and times out after 15 seconds. [The channel](../../apps/agent/agent/channels/discord.ts) checks the secret and [strict wire schema](../../apps/agent/lib/wire.ts). Bad authentication returns 401. Invalid JSON or operation returns 400. The [separate Eve channel](../../apps/agent/agent/channels/eve.ts) uses Vercel OIDC or local development auth.
2. `address` joins `parent/thread/owner/organizer` or `parent/thread/owner/public`. In-place work uses the parent ID twice. For concurrent work by the same requester, the gateway records a separate address with the source ID before admission. Changing destination, requester or organizer status changes the address. The original message ID identifies a turn within it. A repeated start uses the same idempotency key. While an interaction is open, the same source can get pending again and another source can be rejected.
3. `prepare` creates Discord auth, adds dispatch and message IDs, prepares [uploads](files.md) and separates current input from metadata. Multiple fragments have no single quotable source, so the metadata's memory-capture request is empty. Eve queues the input and returns a session ID before a turn ID may exist.
4. [Agent configuration](../../apps/agent/agent/agent.ts) selects `meta/muse-ember-1.1`, disables default tools, installs the update harness and sets a two-hour session timeout. [Identity](../../apps/agent/agent/instructions/identity.md) and [voice](../../apps/agent/agent/instructions/soul.md) are runtime inputs. The active surface comes from [tools](../../apps/agent/agent/tools/) and [connections](../../apps/agent/agent/connections/).
5. [The harness](../../apps/agent/agent/lib/updates.ts) rebuilds model input from events. It checks prior history, refreshes visible memory, can drop earlier messages when evidence went stale, and inserts speaker, origin, quoted discussion, capabilities and current work before the user's request. It repairs interrupted tool batches in model input only. Original execution receipts remain in the event stream.
6. Each read resolves the address again and checks the session. The channel folds a finite stream into a view and finds the turn by its source. No matching turn yet can still mean queued. A running turn supplies a bounded [progress projection](delivery.md). A completed turn first attempts [provider reconciliation](actions.md), then joins uninterrupted reply-phase text, collects history, memory and artifact references and attempts memory capture. Cancellation yields “Stopped.” Missing session, failed outcome, invalid file receipts or unusable answer evidence can yield `lost`.

## Operations after admission

| Operation         | Binding and effect                                                                                                                                       |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`            | Requires the same session. Returns pending, answer or lost. Polling does not submit another prompt.                                                      |
| `stop`            | Adds an exact running turn ID. Requests cancellation and cancels unfinished approval decisions. A previously dispatched write may still have an outcome. |
| `amend`           | Carries actor, correction message, expected revision and the correction text or files. Appends data to the live turn.                                    |
| `answer-question` | Binds one prompt and its requester. Supplies a choice, free text or files.                                                                               |
| `respond`         | Binds the [approval or denial](actions.md) to a review ID and the actual reviewer.                                                                       |
| `audit`           | Resolves the original source in its addressed session. Projects a verified Discord effect for the status path.                                           |
| `finish`          | Ends the session only if the selected source and turn are last, the session is idle and no interaction or turn is active.                                |

## Stop, correction and status

```mermaid
flowchart TD
    M[New Discord message] --> P[Pin sole eligible running task at admission]
    P --> R[Route with scoped work context]
    R -->|Stop| S[Check speaker, thread, session and turn]
    S --> X[Cancel matching turn and open reviews]
    R -->|Amend| A[Compare revision and correction ID]
    A --> E[Append discord.amendment]
    E --> H[Next model request includes accepted revisions]
    H --> F[Completed run acknowledges included revision]
    R -->|Status| V[Select live or recent task]
    V --> B[Filter facts for viewer]
    V -->|Eligible receipt question| U[Audit one effect]
```

[Pinning](../../apps/agent/gateway/work.ts) requires one eligible running task, an older source and a compatible reference when supplied. A retry keeps that target. In a parent channel each speaker can target only their own task.

The [router](../../apps/agent/gateway/route.ts) distinguishes cancellation of the whole task from a correction that withholds one action. This includes direct replies to a pending question. An organizer who addresses Wack directly in the same thread can stop another requester's task. Eve checks that speaker's membership again and keeps the original session and turn. The gateway acknowledges the request only after Eve accepts it. It reports a completed stop only after the turn ends as cancelled.

An amendment needs the original requester, a current running turn with no open interaction and the next revision. Eve rereads the event tail to determine which competing append won. Replaying the same correction can recover the accepted revision.

A recorded correction can arrive while a model call is in flight. The harness associates the revision with a particular attempt. Only a completed run that included it can prove application. Progress distinguishes `recorded`, `applied` and `no-remaining-step`. A correction cannot undo a side effect that has already happened.

A status question can use a running or ready task, or a recent completed summary in this room. The conversation model can summarize visible facts and the last public update. Peers get a restricted description. The gateway answers questions about specific effects from receipts. A precise question such as “Did you change the topic?” can request an audit when the organizer owns the matching thread task and there is no competing target. [Audit lookup](../../apps/agent/agent/tools/list_audit_log.ts) deals with announcements, topics and role grants or revocations. A generic completion message cannot establish that an email was sent.

### Personal action history

The [`list_audit_log` tool](../../apps/agent/agent/tools/list_audit_log.ts) lets an organizer read their own decisions across conversations. It queries `action_records` by principal, optionally filters by tool and status, and returns ten entries by default or up to 25. It checks live access before and after the query. The model receives the tool family, risk, status, update time and reviewer category. The SQL ID, provider receipt and original arguments stay out of the result.

```mermaid
flowchart TD
    Q[Organizer requests status] --> S{Which scope?}
    S -->|Personal log| L[Filter by principal, tool and status]
    L --> C[Refresh access and project summaries]
    S -->|Specific Discord effect| T[Match one original source and turn]
    T --> R[Require one confirmed action]
    R --> V[Validate owner, session and receipt format]
    V --> D[Report the verified Discord change]
```

For the narrower `audit` operation, multiple candidate rows make the answer ambiguous. The channel requires exactly one confirmed action for the original turn and verifies its Discord receipt before reporting the effect. A confirmed reminder record, for example, establishes that the schedule changed. Look for the [occurrence](schedules.md) to check whether it posted.

## Pausing for an answer

```mermaid
sequenceDiagram
    participant E as Eve
    participant G as Gateway
    participant R as Redis
    participant D as Discord
    E-->>G: waiting-for-input with question ID and expiry
    G->>R: Reserve prompt delivery
    G->>D: Question and numbered options
    G->>R: Index Discord message ID to question
    D->>G: Direct reply from requester
    G->>R: Reserve first answer ID against live job
    G->>E: answer-question for exact turn
    E->>E: Refresh access, deadline and interaction
    E-->>G: Resume or cancel
```

[Eve](../../apps/agent/agent/lib/question.ts) projects only the first eligible open `ask_question` when no approval competes. Its ID binds session, turn, source and interaction. Ten minutes run from the opening event. An expiry check rereads the tail before cancelling the still-open turn. A timed pause instead uses [Eve's sleep tool](../../apps/agent/agent/tools/sleep.ts). [Reminders](schedules.md) create separate delivery records for future messages.

[The gateway](../../apps/agent/gateway/question.ts) matches the reply through the delivered prompt, current room, author and one waiting job. Only the requester can answer. An answer can include [attachments](files.md) without any text. A Redis reservation picks one answer message and permits recovery of that same message. A file rejection releases the reservation for another reply. A displayed number selects an option. Other text passes through as text, except cancellation. Saying “yes” here can answer a question. It cannot approve a write.

Tests cover [controls](../../apps/agent/tests/controls.test.ts), [question traces](../../apps/agent/tests/machines/question.test.ts) and [progress](../../apps/agent/tests/progress.test.ts).
