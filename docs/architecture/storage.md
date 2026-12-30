# State, receipts and recovery

A redirect can be live and its action receipt confirmed even if the Discord reply never arrives. Redis, Eve, SQL, Discord and external providers commit changes independently.

## Where a request lives

```mermaid
flowchart TD
    D[Discord source] --> G[Gateway]
    G --> R[(Redis job)]
    G --> E[Eve turn]
    E --> P[Provider call]
    P --> S[(SQL receipt)]
    E --> B[Stage files]
    B --> S
    R --> A[Gateway sends reply]
    S --> A
    A --> D2[Discord message]
    A --> O[(Redis outcome)]
    C[Community bot] --> K[(Redis claims)]
    K --> F[Discord or provider]
    C -->|Buffer| M[(SQL snapshots)]
    C -->|Welcome| T[(Sessions and DM turns)]
```

| Question                          | Lookup key                                     | What can be established                                                              |
| --------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| Did the gateway take the message? | Original message ID in Redis                   | Pending work, a consumed fragment or a recent terminal receipt                       |
| Did Eve start?                    | Session and turn from the job                  | Agent events, tool calls and pending interactions via [the service](../agent/eve.md) |
| Did someone approve a write?      | Session, turn, interaction ID and call ID      | Actor, selected proposal, revision, fingerprint and expiry                           |
| Did the write happen?             | Action status, provider receipt and target     | Confirmed provider state or the need for reconciliation                              |
| Was the answer posted?            | Terminal delivery outcome and Discord message  | Acknowledged send or uncertainty, independently of tool success                      |
| Did a scheduled job run?          | Bot, clock, routine or job name and occurrence | Which scheduler reserved it and what the handler reported                            |

## Redis keys and lifetimes

In the first four rows `{wack:<bot>}` is the literal Redis hash tag with the Discord application ID substituted for `<bot>`. The gateway and community process have separate writer tokens.

| Key or family                                      | Owner and purpose                                                                       | Lifetime                                                                             |
| -------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `{wack:<bot>}:writer`                              | [Gateway](../../apps/agent/gateway/ledger.ts) leadership                                | 30 seconds, heartbeat every 12 seconds                                               |
| `{wack:<bot>}:community:writer`                    | [Community bot](../../apps/bot/coordination.ts) leadership                              | 30 seconds, ten-second loop                                                          |
| `{wack:<bot>}:pending`                             | Hash of first message ID to serialized job                                              | Explicit completion removes the field                                                |
| `{wack:<bot>}:pending:done:<id>`                   | Outcome or consumed fragment marker                                                     | 24 hours                                                                             |
| `…:pending:done:state:<key>`                       | Compare-and-swap records for branches, tasks, feedback, questions, cards and bot claims | Set by each caller                                                                   |
| [Bot claims](../bot/runtime.md)                    | Handler plus event, interaction ID, job plus local minute                               | Five minutes for deduplicated events, a day for commands, 14 days for schedule slots |
| [Event reservations](../bot/events.md)             | Guild, effect and event or subscriber identity                                          | Through one day after start                                                          |
| [Image drops](../../packages/events/image-drop.ts) | Photo thread to batch and optional event                                                | 30 days                                                                              |
| [Commit Overflow](../bot/commit-overflow.md)       | Message grants, reminder claims and user preferences                                    | 400 days, three days and persistent opt-outs respectively                            |
| [Socials](../bot/socials.md)                       | Per-source lease, queue, checkpoint and Instagram rotation state                        | A short lease protects persistent records                                            |

[The shared Redis adapter](../../packages/io/redis.ts) preserves strings, JSON-encodes objects and keeps snowflakes as strings. The ledgers use Bun Redis directly for atomic scripts. Several feature stores key by guild, account, message or user without an application ID. A separate Discord application does **not** isolate all Redis data. Use a separate store for local work.

```mermaid
sequenceDiagram
    participant A as Old gateway
    participant R as Redis
    participant B as New gateway
    A->>R: Admit source and mark fragments atomically
    A->>R: Replace received with ready if unchanged
    Note over A,R: Lease expires
    B->>R: Acquire a fresh token and read pending
    A->>R: Try to replace the same row
    R-->>A: Reject stale writer
    B->>R: Advance saved phase if row still matches
    B->>R: Finish by saving outcome and deleting field
```

The hash has no automatic per-job expiry. [Age checks](../agent/delivery.md) run in the worker. A stale token, failed comparison or unavailable Redis can all prevent a transition. A scan returning no rows during a connection problem is insufficient evidence of an empty queue. Avoid clearing keys for a retry. That can lose an undelivered response or allow a second send.

## SQL ownership and schema

[The shared database client](../../packages/io/database.ts) requires `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`, accepts `libsql:` or HTTPS without embedded credentials, and permits HTTP on `127.0.0.1` outside Vercel. Its fetch wrapper refuses redirects and times out after five seconds. A missing configuration leaves ordinary chat available. Operations that depend on durable state need their own successful read or reservation.

[The Drizzle client](../../apps/agent/lib/db/index.ts) serves provider datasets and Buffer snapshots. Its first configuration stays cached for the process lifetime. Restart the affected workers after changing stores. Check that both the writer and reader resolve the intended database.

```mermaid
flowchart LR
    A[action_records] --> M[memories]
    M --> E[memory_evidence]
    M --> R[memory_reviews]
    M --> D[memory_deadlines]
    M --> Q[memory_dream_queue]
    D --> O[routine_occurrences]
    V[reminder_versions] --> O
    P[routine_provider_checks] --> O
    W[agent_workspaces] --> X[agent_workspace_operations]
    N[native_computers] --> Y[native_operations]
    Z[Provider datasets] --> F[agent_artifacts]
    Z --> B[buffer_snapshots]
    S[welcome_sessions] --> T[welcome_turns]
    H[Reply files] --> I[discord_artifacts]
```

Arrows show logical dependencies. Some associations are enforced by application checks on scope, generation or revision.

| Migration                                                                                                                           | Records and recovery contract                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0002](../../migrations/0002_workspace_receipts.sql)                                                                                | [Virtual workspaces](../agent/workspaces.md) store one snapshot per scope and receipts by scope, generation and operation key. Counters bound the operation history.                                                                                |
| [0003](../../migrations/0003_memory.sql), [0009](../../migrations/0009_memory.sql)                                                  | [Memory](../agent/memory.md) deduplicates admissions per guild. Evidence tracks source identities. Reviews apply to one revision. Deadline and consolidation queues point back to the memory.                                                       |
| [0004](../../migrations/0004_operations.sql), [0008](../../migrations/0008_effects.sql)                                             | [Action records](../agent/actions.md) uniquely bind calls and interactions to sessions. The quarantine index supports lookup of executing or unknown attempts by provider, tool, destination and argument hash. The application performs the check. |
| [0005](../../migrations/0005_routines.sql), [0010](../../migrations/0010_routines.sql), [0011](../../migrations/0011_reminders.sql) | [Scheduled work](../agent/schedules.md) deduplicates occurrences per bot, coalesces checks per destination and stores reminder revisions against approved actions.                                                                                  |
| [0006](../../migrations/0006_native.sql), [0007](../../migrations/0007_native_lifecycle.sql)                                        | [Native work](../agent/workspaces.md) binds a computer generation, limits concurrent writers and keeps uncertain effects available for reconciliation.                                                                                              |
| [0012](../../migrations/0012_artifacts.sql)                                                                                         | [Discord files](../agent/files.md) store a scoped receipt, fingerprint, byte count, content reference and expiry.                                                                                                                                   |
| [0013](../../migrations/0013_providers.sql)                                                                                         | [Buffer snapshots](../bot/socials.md) store daily provider observations. The migration also defines `buffer_operations`, `shopping_carts` and `shopping_cart_items`. The runtime uses none of those three tables.                                   |
| [0014](../../migrations/0014_media.sql)                                                                                             | [Agent media](../agent/files.md) records owner, scope, dispatch, content digest, pathname, visibility, retention and expiry.                                                                                                                        |
| [0015](../../migrations/0015_welcome.sql)                                                                                           | [Member onboarding](../bot/welcome.md) records first-week exchanges, second-week posts and time-limited conversation turns.                                                                                                                         |

## Check migrations locally

Run this from the repository root. It builds the 21 application tables in a new in-memory SQLite database and prints the inventory. It leaves the configured Turso database untouched.

```sh
bun -e '
import { Database } from "bun:sqlite"
const db = new Database(":memory:")
const files = [...new Bun.Glob("migrations/*.sql").scanSync(".")].sort()
for (const file of files) db.exec(await Bun.file(file).text())
console.log(db.query("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name").all("table"))
db.close()
'
```

For an existing database, compare its schema and applied migration history first. Apply only outstanding files in numeric order. The sequence starts at 0002 and contains additive `ALTER TABLE` operations that cannot safely run twice. The local check exercises SQL syntax and ordering. It does not test remote access, data backfills or concurrent writers.

## Gateway restart after a provider write

An organizer approves a provider call. The provider responds, then the gateway restarts before updating the card.

1. Look up the original pending job and the session and turn from its saved phase. A consumed fragment may lead back to an earlier message.
2. Match the action by call or interaction. A confirmed receipt is evidence for that particular operation. An executing or unknown row needs [reconciliation](../agent/actions.md) against the approved arguments and provider.
3. Check the card's desired and applied revisions. The gateway can resume a closing edit independently of executing the action. Check the separate final reply outcome.
4. If an artifact expired or evidence access changed, [delivery](../agent/delivery.md) may stop even with a confirmed write. Preserve the receipt and resolve the delivery issue independently.

Keep source bodies, credentials, raw Redis values and private files out of incident logs. Prefer IDs, revisions, timestamps and classified outcomes.
