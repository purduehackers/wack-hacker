# Community bot runtime

The bot runs slash commands, workshop buttons, community event handlers and scheduled jobs independently of Eve. Selected features make their own model calls, including voice transcription, entry detection and project reactions.

## Startup and ownership

```mermaid
flowchart TD
    A[Bun daemon and live endpoint] --> B[Validate Discord and Redis settings]
    B --> C[Stagger login and acquire community lease]
    C --> D[Verify bot ID and guild]
    D --> R[Build registry once]
    R --> I[Slash commands and badge buttons]
    R --> E[Event router]
    R --> S[Local schedule ticks]
    D --> U[Targeted guild command sync]
    I --> L[Renew writer before effects]
    E --> L
    S --> L
    L -->|Lease lost or shutdown| X[Drain, destroy client and release]
```

[The entry point](../../apps/bot/index.ts) waits six seconds to stagger identification with the gateway. It retries lease acquisition every two seconds. [Coordination](../../apps/bot/coordination.ts) uses a distinct 30-second `community:writer` lease, renewed in the ten-second loop and by handlers. The ready client must match the configured application and have the PH guild. [Shutdown](../../apps/bot/lifecycle.ts) interrupts the heartbeat and allows up to 20 seconds for tracked tasks.

[The registry](../../apps/bot/registry.ts) builds handlers from the verified client, parsed configuration, Redis, reporter and lease renewal callback. Enabling optional integrations generally requires a process restart. [Runtime](../../apps/bot/runtime.ts) attaches listeners once and reuses them across reconnects.

## Commands and buttons

```mermaid
flowchart TD
    D[InteractionCreate] --> A[Check app, guild, actor, room and age]
    A --> B{Interaction owner}
    B -->|Registered slash command| C[Claim interaction in Redis]
    B -->|Badge button on own message| K[Claim and open workshop]
    B -->|Review button| G[Handled independently by gateway]
    C --> P{Privileged lookup?}
    P -->|Yes| F[Defer privately and verify current admin]
    P -->|No| M[Member command]
    M --> X[Execute with renewal callback]
    F --> X
```

- [Registration](../../apps/bot/register-commands.ts) validates two builders. With no arguments the script is a local dry run. **Bot startup applies changes automatically.** It verifies remote identity and inventory, creates or edits changed definitions and removes the retired `badge`, `privacy`, `hack-night`, `image-drop` and `phack` guild commands. Other names are preserved. A channel allowlist does not limit command registration to that room.
- [Dispatch](../../apps/bot/framework/dispatch.ts) checks application, guild, non-pending member, parent, channel type and the initial three-second acknowledgement window. It claims the interaction ID for a day. Access to someone else's Commit Overflow profile needs a live admin check. Privileged work defers privately before the check. A failed operation may produce a private “check the current state” notice.
- [Ping](../../apps/bot/commands/ping.ts) calculates interaction age from its Discord snowflake and reports the websocket ping. [Commit Overflow](commit-overflow.md) builds the project card. [Workshop buttons](badges.md) require a matching bot-authored message. The gateway listens for `wack:`, while workshop clicks use `badge:`.

## Events and audience

[The event router](../../apps/bot/framework/events.ts) groups handlers by event type. Message create, update and delete, reaction add and remove, and thread create and delete use the parent channel. A partial update is fetched and checked against its IDs. The router ignores bot and webhook traffic with a narrow exception for Wack Hacker's own Commit Overflow marker reactions. Guild event subscriptions take a separate route that verifies the external guild-only event and human subscriber.

`permitted` refreshes the parent. Ordinary event rooms must be visible to everyone. Organizer-configured rooms and the full-guild moderation destination must be private and pass the [organizer overwrite check](../../packages/discord/members.ts). Feature registries additionally exclude private rooms from public publishing. A valid source alone cannot authorize an arbitrary destination.

For each eligible handler, `matches` runs before an optional [five-minute deduplication claim](../../apps/bot/framework/dedup.ts). The key includes the handler name. Independent handlers can process the same message concurrently. The router renews ownership and instruments results with [the reporter](../../apps/bot/utils/result/observe.ts). A failed handler does not cancel siblings.

## Clock and schedule claims

```mermaid
flowchart TD
    T[Ten-second heartbeat] --> M[Floor to UTC minute]
    M --> S[Skip repeated minute or busy job]
    S --> C[Match cron in configured timezone]
    C --> R[Claim job name and local minute for 14 days]
    R --> A[Recheck bot, config revision, age and lease]
    A -->|Stale| K[Mark skipped]
    A -->|Current| J[Run with time-bounded renewal]
    J -->|Success| Y[Confirmed slot]
    J -->|Failure or missing acknowledgement| U[Unknown or outstanding claim]
```

[The clock](../../apps/bot/clock.ts) hashes the room selectors, badge channel and Instagram account to catch changes during work. [The scheduler](../../apps/bot/framework/schedules.ts) admits a matching tick within 120 seconds and reserves the [Indianapolis wall-clock minute](../../packages/events/dates.ts) independently of credential changes. Production also checks legacy event and schedule claims. A job that misses a minute needs its own catch-up logic. A confirmed slot means the handler returned success, which can include a deliberate no-op.

| Job                             | Indianapolis time unless marked UTC                    | Guide                                 |
| ------------------------------- | ------------------------------------------------------ | ------------------------------------- |
| Website event sync              | Daily 09:00                                            | [Events](events.md)                   |
| Photography, countdown, cleanup | Friday 20:00, Friday 23:58, Sunday 18:00               | [Hack Night](events.md)               |
| Forum reconcile                 | Minute 17 every three hours                            | [Commit Overflow](commit-overflow.md) |
| Builder reminders and catch-up  | Daily 18:00, catch-up checks minutes 1–59 of each hour | [Commit Overflow](commit-overflow.md) |
| Feed poll and delivery          | Every five minutes and every minute                    | [Socials](socials.md)                 |
| Instagram refresh               | Daily 09:15                                            | [Socials](socials.md)                 |
| Buffer snapshots                | Daily 09:00 UTC                                        | [Buffer](socials.md)                  |
| Badge status                    | Every minute                                           | [Badges](badges.md)                   |

Longer execution windows apply after admission for Buffer (250 seconds), forum reconciliation and reminders (30 minutes), and the countdown (130 seconds). Schedule claims remain for 14 days. Investigate a `Bot schedule needs review` log against the feature's own state before considering a replay.

Tests cover [registration](../../apps/bot/tests/registration.test.ts), [dispatch](../../apps/bot/tests/dispatch.test.ts), [event routing](../../apps/bot/tests/events.test.ts) and [scheduling](../../apps/bot/tests/schedules.test.ts).
