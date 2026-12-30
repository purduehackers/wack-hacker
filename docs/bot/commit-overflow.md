# Commit Overflow

A builder keeps one project thread in the public forum. A green square requests publication of an update. Wack Hacker's ✅ means the site accepted that post during a sync. The portfolio service calculates days, streaks and badge progress. Check the site for those totals.

## Reading a project

```mermaid
flowchart TD
    U[Builder in Discord] --> C[Slash command]
    U --> E[Conversation with Wack Hacker]
    C --> A[Private avatar PNG]
    C --> S[Signed portfolio reads]
    C --> N[Redis reminder preferences]
    E --> N
    E --> S
    E --> D[Discord posts and reactions]
    S --> P[Validated project profile]
    P --> R[Shared project card renderer]
    R --> I[Slash interaction reply]
    R --> Q[Agent embed queue by dispatch and call]
    Q --> G[Gateway final reply]
```

[The command](../../apps/bot/commands/commit-overflow.ts) handles seven subcommands. `/commit-overflow view` can share the caller's own card. Looking up someone else through the command requires a current admin check and a private response. The other subcommands use private replies.

| Subcommand               | What the caller gets                               |
| ------------------------ | -------------------------------------------------- |
| `view [user]`            | Project, commits, days and streaks from the site   |
| `progress`               | Community totals and season progress               |
| `updates`                | The caller's latest five published updates         |
| `notifications [enable]` | Read or set the builder's reminder preference      |
| `save [message]`         | Request a green marker in this project thread      |
| `unsave [message]`       | Remove the publication request for that post       |
| `avatar`                 | Render a PNG with optional hat and placement edits |

[Command wiring](../../apps/bot/commands/index.ts) tries `COMMIT_OVERFLOW_READER_SECRET` for reads and defaults to `COMMIT_OVERFLOW_SECRET` when the reader is undefined. [Registration](../../apps/bot/commit.ts) rejects credentials under 32 characters and reuse of the bot token, Redis URL or ingress secret. Forum listeners, reconciliation and reminders require the publisher secret and inclusion of the public forum outside organizer rooms. A reader alone can support lookups.

[Agent tools](../../apps/agent/agent/lib/providers/commit-overflow/index.ts) expose project and community reads, recent updates, cards, notifications and save or unsave actions. [Site reads](../../apps/agent/agent/lib/providers/commit-overflow/site.ts) request a profile or community statistics. [Recent updates](../../apps/agent/agent/lib/providers/commit-overflow/list_updates.ts) can use the profile to locate the thread, then read Discord directly, even before publication. They default to ten owner posts, at most 25, and exclude the triggering request.

[Both card paths](../../packages/commit-overflow/card.ts) use the same renderer. The agent [queues an embed](../../apps/agent/lib/embed-queue.ts) under the Discord dispatch and tool call with a 24-hour lifetime and ten-card limit. The gateway delivers it with the final reply. A successful tool result means queued.

## Who can mark an update?

```mermaid
sequenceDiagram
    participant U as Builder or moderator
    participant W as Wack Hacker
    participant R as Redis
    participant D as Forum thread
    U->>W: Save or unsave
    W->>D: Verify scope, actor, owner and target
    W->>R: Claim marker change for this message
    alt Save
        W->>R: Record actor, owner, thread and time
        W->>D: Recheck access and add green square
    else Unsave
        W->>R: Revoke grant
        W->>D: Remove green markers
    end
    W->>R: Release matching lock
    D-->>W: Reaction event triggers reconciliation
```

[The slash handler](../../apps/bot/integrations/commit-overflow-marker.ts) accepts a message ID or Discord link inside the current thread. With no selection it searches the most recent 100 messages for an eligible owner update. The opening post, webhooks, other authors, the pinned guide, locked threads and archived threads cannot qualify. It rechecks the live public forum, current membership, view and history access, owner or Organizer or Hack Bishop role, and writer ownership.

A 180-second lock serializes slash changes to the same message. [A save grant](../../packages/commit-overflow/index.ts) lasts 400 days. If the access recheck or reaction add fails, the bot revokes the grant. A lost response may still leave a visible marker. The grant lets the publisher distinguish Wack Hacker's authorized reaction from an unrelated bot reaction. [Agent saves](../../apps/agent/agent/lib/providers/commit-overflow/saving.ts) resolve the requested member, thread and post through the agent's approved action path.

The owner or an eligible moderator can also react directly using 🟩 or the configured green emoji. A 📌 reaction by an authorized participant requests a pin independently of publication.

## Rebuilding the public portfolio

```mermaid
flowchart TD
    E[Thread, message or marker change] --> S[Serialize sync for this thread]
    J[Minute 17 every third hour] --> L[Enumerate active and archived threads]
    L --> S
    S --> T{Deleted thread?}
    T -->|Yes| X[Deletion snapshot with no posts]
    T -->|No| H[Read all pages and verify starter]
    H --> M[Check owner posts, reactions and grants]
    M -->|Incomplete read| B[Block this attempt]
    M -->|Complete| P[Build snapshot and recheck public visibility]
    P --> W[Recheck writer and POST signed snapshot]
    X --> W
    W --> A{Accepted active project?}
    A -->|Yes| C[Reconcile check marks with accepted IDs]
    C --> R[Enroll builder and pin welcome]
    A -->|No| N[Leave Discord acknowledgements unchanged]
```

1. [The bridge](../../apps/bot/integrations/commit-overflow.ts) refreshes a whole project after creation, changes, deletion or marker activity. A periodic sweep repairs missed events and refreshes expiring attachment URLs. It requires advancing cursors through archived pages.
2. The starter must belong to the nonbot thread owner. Each marked owner update carries its original timestamp, text, attachments and reply count. The collector handles forwarded snapshots and restricts channel-name expansion to public guild channels. The deletion case sends a tombstone. A partial history never replaces a complete project.
3. The publisher signs the timestamp and exact JSON bytes for `POST https://commit.purduehackers.com/api/discord`. For an active, non-preview `ok` response, the bot adds checks only to accepted IDs and removes stale checks. An archived project may sync without a Discord acknowledgement.
4. Enrollment adds the Commit Overflow role if missing and reuses or sends a welcome with the profile link, then pins it. These effects can fail after publication. If someone sees 🟩 without ✅, inspect grant or reactor eligibility, site acceptance and thread status before asking them to post again.

## Builder reminders

```mermaid
flowchart TD
    J[18:00 run or catch-up tick] --> W{In reminder window?}
    W -->|Yes| T[Read active project and marked updates]
    T --> D[Map original post times to season days]
    D --> P{Enabled and missing today?}
    P -->|Yes| H[Add opt-out hint after two missed days]
    H --> C[Claim thread and day for three days]
    C --> V[Recheck window, access and ownership]
    V --> S[Ping owner with remaining time]
    S -->|Uncertain result| K[Retain claim]
    S -->|Definite refusal| R[Allow recovery]
```

[This season's code](../../apps/bot/integrations/commit-overflow-reminders.ts) spans December 21, 2026 through January 11, 2027 with a 06:00 Indianapolis reset. Opening activity is folded into day one. The last deadline is January 12 at 06:00. A post at 05:50 belongs to the preceding day even if the owner marks it at 06:10. Season constants and the slash save cutoff need review together when the challenge changes.

Reminders default on. Disabling adds a user to the shared opt-out set. Two consecutive completed misses since joining trigger the opt-out hint. The main job runs at 18:00. Catch-up checks minutes 1–59, gated to the eligible window with a special opening-day rule. An in-process guard bounds repeated scans. Per-thread daily claims also survive a restart. A known refusal or a skipped send can release the claim. A missing acknowledgement keeps it.

## Avatar rendering

[The private command](../../apps/bot/integrations/commit-overflow-avatar.ts) fetches the Discord avatar, including the default avatar case. [The renderer](../../apps/bot/integrations/commit-overflow-avatar-render.ts) applies Atkinson dithering on a 128-pixel grid and scales to 512 pixels with nearest-neighbor sampling. The optional hat has a reusable base and editable position, rotation and scale. Resetting position and resetting all adjustments are separate operations. The agent's [profile picture tool](../../apps/agent/agent/tools/commit_overflow_pfp.ts) uses the [reply file path](../agent/files.md).

Tests cover [commands](../../apps/bot/tests/commands/commit-overflow.test.ts), [markers](../../apps/bot/tests/integrations/commit-overflow-marker.test.ts), [sync](../../apps/bot/tests/integrations/commit-overflow.test.ts), [portfolio](../../apps/bot/tests/integrations/commit-overflow-portfolio.test.ts), [reminders](../../apps/bot/tests/integrations/commit-overflow-reminders.test.ts), [images](../../apps/bot/tests/integrations/commit-overflow-avatar.test.ts) and [shared grants](../../packages/commit-overflow/tests/index.test.ts).
