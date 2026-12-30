# Scheduled posts, initiative and reminders

The agent has two clocks. Eve can enqueue work even while Discord is disconnected. The gateway can observe events and owns posting. Both consult the same channel configuration and SQL occurrences. The bot has a separate scheduler for recurring community operations.

## Sources of work

```mermaid
flowchart TD
    E[Eve minute tick] --> W[Weekly jobs]
    E --> T[Due reminders and commitments]
    G[Gateway listeners] --> H[Unanswered messages]
    G --> P[Calendar signals and audits]
    W --> O[SQL occurrence per bot and occurrence ID]
    T --> O
    H --> O
    P --> O
    O --> C[Gateway claims and investigates]
    C --> V[Recheck evidence, audience and budget]
    V --> D[Submit and await Discord ID]
```

[Eve's minute schedule](../../apps/agent/agent/schedules/routines.ts) checks application schedule auth, recovers actions and reminder receipts, advances due work and enqueues eligible occurrences. Recovery runs even with public routines disabled. [The gateway](../../apps/agent/gateway/initiative.ts) wakes on Discord events and uses its sweep to inspect due jobs. A routine uses its own identity. It cannot borrow the speaker's organizer tools or Eve session.

| Routine               | Trigger and deadline                                                                 | What can prevent a post                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `unanswered-help`     | Eligible ambient message, 90 seconds of quiet, expires ten minutes after the message | A reply, edit, deletion, thread, opt-out or no useful contribution. Suggest mode offers help. Assist mode can draft or check public sources. |
| `project-checkin`     | Monday at 18:00 Indianapolis time with a 15-minute window                            | Recent conversation within 30 minutes                                                                                                        |
| `hack-night-reminder` | Friday at 18:00 with a 15-minute window                                              | A recent Hack Night mention in the last six hours or no unique eligible imminent Discord event                                               |
| `provider-event`      | Calendar signal, suspected discrepancy or periodic recheck, ten-minute window        | Missing, ambiguous, changed or agreeing listings                                                                                             |
| `commitment-due`      | Explicit reviewed deadline with a 30-minute window                                   | Unverified record, changed revision, lost source or unavailable original thread                                                              |
| `reminder`            | Owner-approved one-off or recurring schedule, 15-minute grace                        | Edit, cancellation, changed policy, opt-out, lost organizer access or stale content                                                          |

## Enable a channel deliberately

The two environment variables are JSON objects keyed by parent snowflake. These examples use a fictitious ID. The example enables only offers of help, with a one-hour cooldown and two per local day. The same parent must be in `DISCORD_CHANNEL_IDS` if it is restricted.

`WACK_CHANNEL_POLICY`

```json
{
  "123456789012345678": {
    "environment": "help",
    "initiative": "suggest",
    "memory": "ephemeral",
    "cooldownSeconds": 3600,
    "dailyBudget": 2
  }
}
```

`WACK_ROUTINES`

```json
{
  "123456789012345678": {
    "revision": 1,
    "routines": ["unanswered-help"],
    "optOuts": []
  }
}
```

[Channel schema](../../apps/agent/lib/policy.ts) accepts `social`, `community`, `help`, `organizer` or `project` environments. Memory is `ephemeral`, `review` or `project` with optional `projectScope` of `thread` or `parent`. Default initiative is `off`. Neither `off` nor `observe` authorizes unsolicited posts. `suggest` supports unanswered help. Weekly, calendar and commitment posts require `assist` and a positive budget. Commitments also require durable memory.

[Plan validation](../../apps/agent/lib/routines.ts) requires a positive revision, unique routine names and valid opt-out IDs. Malformed plans yield no named routines. Ordinary occurrences bind the revision and digest of settings including opt-outs. A configuration change can cancel queued work. Cooldowns and daily counts use a shared Redis compare-and-set per destination and reset the daily count at Indianapolis midnight. An attempted submission can spend budget even if Discord never acknowledges it.

## Two kinds of timed message

```mermaid
flowchart TD
    A[Organizer requests reminder] --> L[List current schedule if editing]
    L --> B[Approve exact text, timing and target]
    B --> S[Save schedule revision]
    S --> R[Derive due occurrence]
    C[Human commitment in original message] --> K[Parse explicit deadline]
    K --> V[Verify memory and evidence]
    V --> J[Derive due occurrence]
    R --> X[Rebuild from approved revision]
    J --> Y[Rebuild from original conversation]
    X --> Z[Gateway submission]
    Y --> Z
```

**Explicit reminders.** [The tool](../../apps/agent/agent/tools/reminder.ts) lists the requesting organizer's own schedules at a destination, defaulting to the current parent. Creating, editing or cancelling uses requester review. Edit and cancel require the exact ID and revision. [Storage](../../apps/agent/lib/reminders.ts) binds bot, owner, destination and reminder policy. A one-off needs a future ISO time with offset. A recurring schedule needs five cron fields and a timezone. A late approval cannot authorize a past start.

Literal text is the default. Prompt mode generates fresh text without member tools and can skip when facts are insufficient. Hack Night prompts require checked calendar evidence. Explicit reminders use the reminder plan's revision and opt-outs, independently of the unsolicited initiative budget. A saved schedule confirms registration. Look at its occurrence for proof of posting.

**Commitments.** [Deadline extraction](../../apps/agent/lib/memory/commitments.ts) recognizes one future Discord timestamp or offset-bearing ISO datetime after a supported phrase such as “by”. The time must precede expiry. The queue retains a record ID and revision. The sender rechecks the verified evidence, removes links and mention formatting and stays in the original conversation. A locked, archived or inaccessible thread cannot fall back to its parent.

## Calendar investigation

[Event signals](../../apps/agent/gateway/signals.ts) prompt a fresh comparison. [The auditor](../../apps/agent/gateway/event-audit.ts) matches the public Hack Night version and source against one Discord event, compares start times to the minute and compares usable locations after normalization. A discrepancy key includes the relevant times and locations, so repeated observations of the same mismatch can coalesce. A conflict post includes links and a possible correction. It changes neither calendar. The answer uses details that agree. The bot's [event synchronization job](../bot/events.md) handles publication separately.

## Safe submission

```mermaid
stateDiagram-v2
    [*] --> scheduled
    scheduled --> eligible
    eligible --> claimed
    claimed --> investigating
    investigating --> prepared
    prepared --> submitted
    submitted --> completed: Discord message ID
    submitted --> unknown: Lost acknowledgement
    investigating --> skipped: No useful evidence
    prepared --> cancelled: Access or policy changed
    prepared --> claimed: Expired pre-send claim
    eligible --> expired: Window closed
```

[RoutineStore](../../apps/agent/lib/routine-store.ts) issues a 60-second claim token. Before submission a successor can reclaim an expired investigation. The gateway checks the policy, source, current discussion and any generated research again, reserves budget and persists `submitted` before sending. It checks evidence once more after that wait. It must still own the gateway lease and remain inside the submission window. An acknowledged message in the expected channel completes the row. A lost acknowledgement leaves `unknown` and prevents automatic redelivery.

Tests cover [clock and policy](../../apps/agent/tests/routines.test.ts), [claims](../../apps/agent/tests/routines-store.test.ts), [initiative](../../apps/agent/tests/initiative.test.ts), [calendar comparisons](../../apps/agent/tests/event-audit.test.ts) and [reminder revisions](../../apps/agent/tests/reminders.test.ts).
