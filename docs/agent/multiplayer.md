# How Wack Hacker follows a conversation

A **branch** answers “which exchange does this message belong to?” A **task** belongs to one requester. Two people can contribute to a branch without sharing an Eve session, work files or control over each other's requests.

## From a Discord event to a request

```mermaid
flowchart TD
    M[MessageCreate] --> Q{Reply to a recorded question?}
    Q -->|Yes| A[Match prompt, requester and turn]
    Q -->|No| F{Human in an enabled room?}
    F -->|No| X[Ignore]
    F -->|Yes| R[Resolve reply and branch]
    R --> D{Should Wack Hacker speak?}
    D -->|Evidence only| O[Record a reply edge]
    D -->|No branch or invitation| I[Consider optional initiative]
    D -->|Yes| B[Collect one speaker's fragments]
    B --> P[Pin any live task and admit in Redis]
    P --> L[Refresh access and read originals]
    L -->|Changed or denied| X
    L -->|Valid| T[Stop or route]
```

1. [Discord.receive](../../apps/agent/gateway/discord.ts) checks the [question index](../../apps/agent/gateway/question.ts) before ordinary intake. A reply to a known prompt cannot silently turn into a new command.
2. [Intake](../../apps/agent/gateway/intake.ts) accepts human messages in the configured guild's text channels and public threads, including posts under a forum. Scope follows the parent. Bots, webhooks, system messages and forwards drop out. A leading bot mention or a reply addressed to the bot starts a request. A known bot reply edge can also invite an answer. Merely mentioning Wack Hacker mid-sentence is insufficient.
3. [Relationships](../../apps/agent/gateway/relationships.ts) looks for the exact reply target in the same channel first. An unknown reference starts fresh only when addressed. An untagged answer can follow one open question for that speaker in that room. A promoted thread keeps its own branch. A new mention can use nearby conversation without taking over an earlier task.
4. [Attention](../../apps/agent/gateway/attention.ts) separates answering, observing and ignoring. A reply to another human can add evidence. The leader can follow up unprompted in a promoted thread. An expected speaker can answer a recent conversational question. The router interprets the content of these messages, including code and quotes. Only eligible ignored traffic without a branch reaches [initiative](schedules.md).
5. A direct question ending in `?` or `？` gets a 150 ms collection window. Other bursts wait 620 ms after a fragment, capped at two seconds or 12 messages. A fragment joins exactly one matching speaker, channel and compatible reply path. A new direct request stays separate. Collection is in process memory until admission.
6. The gateway pins a possible control target, then atomically admits the first ID and marks the others consumed. `loadRequest` refreshes the parent, destination and member, fetches the original messages and checks identity, edits, reply reference and addressing. An edited fragment invalidates the request. The gateway joins the fragments in order. A transient lookup failure can wait for the next sweep.

## How context gets built

```mermaid
flowchart TD
    G[Redis paths for parent] --> R[Candidate message IDs]
    M[Current message] --> H[Fresh room and history checks]
    H --> C[Live reply chain]
    H --> P[Recent room page and eligible parent messages]
    R --> P
    C --> E[Deduplicate and pack chronological quotes]
    P --> E
    E --> T[Inline router]
    K[Visible memory revisions] --> T
    O[Speaker, origin and own active work] --> T
    E -->|Rebuilt on start| V[Eve request metadata]
```

The graph holds up to 48 branches per parent, with 24 references per branch. Entries age out after 30 minutes of inactivity. The expected-reply window is 75 seconds. Redis stores reply edges. The router gets attributed messages from Discord, even when a quiet gap outlasts a branch.

[Context assembly](../../apps/agent/gateway/context.ts) checks history permissions for both speaker and bot. It follows the live reply chain, considers recent branch references in the current room or parent, and can supplement an unanchored request with nearby chat. The selection limit is 12 with a target and 20 otherwise. Packing uses a 6,000-byte budget, skips oversized quotes, removes duplicates and labels quotes as untrusted. A public thread can draw on its parent. A parent scan cannot import arbitrary child discussions. Missing evidence can produce an empty context.

[Origin](../../apps/agent/lib/context.ts) describes the speaker, room, local time and trigger before a thread move. [Work context](../../apps/agent/gateway/route.ts) requires the same owner, organizer flag, parent and destination. A peer can see shared quotes without receiving another person's corrections or artifact inventory.

## Where the answer goes

```mermaid
flowchart TD
    R[Router result] --> S[Inline response]
    S --> C[Stay silent, react, answer or clarify]
    R --> T[Task control]
    T --> L[Check pinned task]
    R --> W{Tool work}
    W -->|In thread or work_here| H[Keep current room]
    W -->|Promoted| D[Direct to thread]
    W -->|New thread| B[Reserve branch and check audience]
    B --> U{Verified thread?}
    U -->|Yes| V[Save promotion and refresh memory]
    U -->|No| H
    H --> J[Ready for Eve]
    V --> J
```

The [router](../../apps/agent/gateway/route.ts) requests structured output from `meta/muse-ember-1.1`, with a 4.5-second deadline and no retries. Invalid output or a failed call can produce a retry prompt. The model chooses whether it needs tools, including file inspection. The gateway validates reaction shape and limits public titles to 72 characters. Discord replies disable notifications for literal mentions. Unsafe titles fall back to “Project discussion”. The model supplies a title. The gateway selects the destination.

Promotion reserves the branch with a compare-and-set. A competing message waits. If Discord loses the create acknowledgement, the gateway looks up the starter message ID as a thread ID and verifies type and parent. If it cannot establish a matching thread, it releases the reservation and can work in place. A later parent request for the promoted branch normally redirects to that thread.

## Two requesters in one thread

| Discord exchange                                                | Expected behavior                                                                                                                             |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Maya asks Wack Hacker for a plan. It asks how many people.      | The reply records Maya as the expected speaker.                                                                                               |
| Jules replies to Maya with a number.                            | The contribution can become a quote. Jules does not take control of Maya's task.                                                              |
| Maya replies to Wack Hacker and asks for a file.                | The explicit edge selects the discussion. Work may open a thread on Maya's message.                                                           |
| Jules mentions Wack Hacker in that thread for a different file. | Jules gets a separate session. Both tasks can run concurrently. A separate request from Maya can also proceed while a draft waits for review. |
| Maya replies “stop” to her own running task.                    | Cancellation checks the pinned source and turn. It cannot be redirected to Jules's task.                                                      |
| An organizer asks Wack to stop Maya's task in the same thread.  | Eve checks the organizer's current role and the pinned turn. Maya keeps control of corrections and draft review.                              |

Tests cover [attention cases](../../apps/agent/tests/attention.test.ts), [branch selection](../../apps/agent/tests/relationships.test.ts), [context assembly](../../apps/agent/tests/context.test.ts) and [gateway scenarios](../../apps/agent/tests/gateway.test.ts).
