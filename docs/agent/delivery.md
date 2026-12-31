# Gateway delivery and crash recovery

The first Discord message ID serves as the Redis pending hash field, Eve admission key and final send nonce. Approval cards, questions and progress messages have their own identities.

## Writer ownership

```mermaid
flowchart TD
    A[Gateway instance with random token] --> B{Acquire Redis writer lease?}
    B -->|Held elsewhere| W[Wait two seconds]
    W --> B
    B -->|Yes| C[Log in and verify bot identity]
    C --> D[Listen and renew every 12 seconds]
    D --> S[Sweep pending jobs and initiative]
    S --> L{Token still owns lease?}
    L -->|Yes| M[Compare saved row and mutate]
    M --> D
    L -->|No| F[Fence local callbacks and exit]
    D -->|Shutdown| X[Stop intake and drain]
    X --> F
    F --> R[Destroy client and release own token]
```

[Startup](../../apps/agent/gateway/index.ts) acquires a 30-second lease before login. [Ledger](../../apps/agent/gateway/ledger.ts) checks its random token in the same Redis script as a protected operation. Replacement and completion also compare the entire prior serialized row. The old writer cannot delete a successor's lease. These checks cover Redis operations. They cannot recall an HTTP request already sent to Discord.

Events wake the sweep. While jobs remain, the monitor can sweep every 750 ms. A heartbeat also schedules work when idle. A per-source busy set prevents concurrent steps inside one process. Shutdown stops intake, renews once, waits up to 20 seconds for listeners and background work, then fences the ledger. A successor reads pending rows after acquiring ownership. Invalid records or rows with the wrong source key are skipped, so investigate persistent unreadable entries.

## The four saved phases

```mermaid
stateDiagram-v2
    [*] --> received: Admit ID
    received --> ready: Select work
    received --> paint: Inline reply
    received --> retired: Ignore
    ready --> running: Eve accepts
    running --> running: Poll or pause
    running --> paint: Answer
    ready --> paint: Terminal response
    ready --> retired: Ineligible
    running --> retired: Ineligible
    paint --> delivered: Discord confirms
    paint --> uncertain: Retry window ends
    paint --> retired: Stop before send
    delivered --> [*]
    uncertain --> [*]
    retired --> [*]
```

[Work records](../../apps/agent/gateway/work.ts) describe the last durable boundary. [Discord.step](../../apps/agent/gateway/discord.ts) renews the lease, checks delivery eligibility and dispatches by phase.

| Saved phase | Data needed to resume                                                          | Next operation                                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `received`  | Source, fragments, owner, original channel, branch and possible control target | Reread the original messages and decide. Older received or painting work in the same branch can hold it back.                                    |
| `ready`     | Original IDs plus destination, organizer flag, objective and memory references | Wait for ordering, reload originals and send `start`. In a thread, other owners also count for ordering. In a parent, work is ordered per owner. |
| `running`   | Session, optional turn, progress, corrections and notice state                 | Poll `read`. Match session and any known turn. Refuse older progress revisions. Synchronize pending interactions before advancing.               |
| `paint`     | Final text, evidence references, optional artifacts and first-attempt time     | Revalidate, stamp the row, send and record the acknowledgement. Never start the agent again from this phase.                                     |

The job age limit is 30 minutes for received and ready, 150 minutes for running and paint, measured from intake. A lost Eve result is rendered as an explicit recovery failure. A transient contact error keeps the row. On retirement the gateway attempts to stop a known organizer turn and synchronize its interactions. Finishing atomically deletes the matching pending row and saves an outcome for 24 hours. Consumed fragment markers also last 24 hours but carry no proof of delivery.

## What people see while waiting

```mermaid
flowchart TD
    R[Ready objective] --> T[Eve admits the job]
    T --> A[Initial acknowledgement]
    E[Eve calls and completed runs] --> P[Project bounded milestones]
    P --> G{Running, unblocked and interval elapsed?}
    G -->|Yes| N[Select one new verified or qualified update]
    G -->|No| Q[Stay quiet]
    A --> C[Save notice state with job]
    N --> C
    C --> D[Best effort post with notifications suppressed]
    P --> S[Viewer-specific status on request]
```

- Typing is a transient signal, throttled to eight seconds per source and destination. The gateway waits for Eve to admit the job before it announces the objective. Queued follow-ups stay quiet.
- [Eve progress](../../apps/agent/agent/lib/progress.ts) classifies calls by adapter and validates their outputs. A successful HTTP exchange alone is insufficient. For example, a web call without usable evidence can be `attempted`. An interrupted write can be `unknown`. The [wire projection](../../apps/agent/lib/progress.ts) holds up to 12 milestones and nine file summaries.
- [Notice selection](../../apps/agent/gateway/progress.ts) waits at least 12 seconds between updates and skips blocked work. It prefers staged files and confirmed lookups. Ordinary work can name a lookup in progress. Internal commands and unsuccessful attempts stay out of the chat. After 30 quiet seconds a generic check-in can fill that slot. Thread recaps get at most one update after the acknowledgement. The gateway records sent categories before the optional post. Losing an update is possible. Repeated polls do not replay it.

## Committing the final reply

1. Load any eligible staged embeds and [verified files](files.md). Check destination and requester again. Refresh organizer access after file downloads. Recheck [history](history.md) and [memory](memory.md) references. A failed verification before sending can replace the result with a safe explanation. After a possible send the outcome becomes uncertain.
2. Persist `attempt` before the network write. [paint](../../apps/agent/gateway/paint.ts) strips recognized internal receipt strings, disables mentions, enforces the source nonce and references the original message only in the same room. Over 2,000 characters, it shows the opening paragraph if it fits and attaches the full text as `wack.md`.
3. If Discord acknowledged a post but Redis missed completion, the same nonce can be retried within the [90-second window](../../packages/discord/nonce.ts). The window starts at the first attempt. An expired attempt needs a Discord check before any manual resend.
4. Record a reply edge, keep the latest task summary for 30 minutes and finish as delivered. An eligible final Eve reply also gets a seven-day feedback binding. Reaction adds are deduplicated per message, user and emoji. A standard ✅ can ask Eve to finish the latest idle session after a fresh access check. A different actor needs review privileges.

[Approval cards](actions.md) recover independently of final replies. Tests cover [ledger transitions](../../apps/agent/tests/ledger.test.ts), [delivery traces](../../apps/agent/tests/machines/delivery.test.ts) and [rendering](../../apps/agent/tests/paint.test.ts).
