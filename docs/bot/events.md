# Events, Hack Night and photography

An organizer can publish a website event, list it on Discord, collect RSVPs on Luma, change the room and dashboard, and add photos to a gallery. Each surface has its own identity and acknowledgement.

| Question                | Where to look                                    | Identity to carry forward                           |
| ----------------------- | ------------------------------------------------ | --------------------------------------------------- |
| What's published?       | Payload CMS or the public events site            | Document ID, event type and slug                    |
| What does Discord show? | Guild scheduled events                           | Scheduled event ID, start and source link           |
| Where do I register?    | Event's Luma or website link                     | Verified RSVP URL                                   |
| Is Hack Night running?  | Room prefix and dashboard configuration          | Channel ID and dashboard version                    |
| Where did my photos go? | Thread binding, CMS media records, event gallery | Thread ID, batch, message, attachment and media IDs |

## Event discovery

```mermaid
flowchart TD
    Q[Member asks about the next Hack Night] --> C{CMS MCP configured?}
    C -->|Yes| M[cms__findEvents with fixed query]
    C -->|No| P[public_events on website feed]
    M --> V[Validate public event fields]
    P --> V
    V --> A[Answer with published details]
    D[Discord calendar question] --> L[discord__list_events]
    L --> G[Guild scheduled events]
    W[Website] --> T[Scheduled event audit]
    G --> T
    T --> N[Report discrepancies to organizers]
```

[The CMS connection](../../apps/agent/agent/connections/cms.ts) accepts an empty argument object for the member lookup. Wack Hacker supplies an empty document ID, disables drafts, sets depth zero and requests the first published future `hack-night` ordered by start. Supplying a specific ID could bypass the publication filter. The response must match the [public projection](../../packages/events/event-feed.ts) before the agent can use it. Organizers have a separate reviewed tool surface.

[The website tool](../../apps/agent/agent/tools/public_events.ts) is selected when CMS MCP configuration is absent or invalid. A failed configured CMS call does not automatically switch sources. [Calendar reads](../../apps/agent/agent/lib/calendar.ts) show members the full names and times of upcoming external Discord events without channel restrictions. [The gateway audit](../../apps/agent/gateway/event-audit.ts) compares listings and reports discrepancies. The bot's daily job below is the writer.

## From a website draft to a scheduled event

[Hack Night registration](../../apps/bot/hack.ts) requires the fixed public Hack Night parent within `DISCORD_CHANNEL_IDS` and outside `ORGANIZER_CHANNEL_IDS`. `PAYLOAD_CMS_API_KEY` enables the website sync and photo archive independently of the agent's MCP credentials. Room jobs and the RSVP listener can register without it.

```mermaid
sequenceDiagram
    participant B as Bot at 09:00
    participant C as Payload
    participant R as Redis
    participant D as Discord
    B->>C: List upcoming events
    opt Next Hack Night within seven days is explicitly unpublished
        B->>R: Reserve publish by CMS ID
        B->>C: Publish validated record with current slug
    end
    B->>D: List current guild scheduled events
    loop Each eligible published event
        B->>B: Compare source marker, URL and name with start
        opt No match and first attempt for this ID
            B->>R: Reserve create by CMS ID
            B->>D: Create external guild event
            D-->>B: Add acknowledged event to local inventory
        end
    end
```

1. [Daily sync](../../apps/bot/schedules/website-event-sync.ts) runs at 09:00 Indianapolis time. It considers the first upcoming numbered Hack Night within the publication window. A published one prevents early publication of the following draft. The name test expects a version such as `Hack Night 5.0`.
2. Creation covers **all** eligible published events. Each needs a name, slug, category, future start and explicit later end. The mapper flattens Lexical text, truncates for Discord and reserves room for the official URL with `#cms-event-<id>`. It uses a location fallback if needed.
3. A stable marker on the official origin survives a rename. The same website path or a case-insensitive matching name with the same exact start also prevents creation. Existing Discord entries remain unchanged, even when the website time changes. Review those differences manually.
4. [Write reservations](../../apps/bot/schedules/website-event-sync-claim.ts) use `events:<guild>:<effect>:<id>` with set-if-absent through 24 hours after the start. The bot refreshes its writer before and after claiming. A minute claim alone would allow another create the next morning.
5. The loop records failures and continues where it can. If a request times out, the next run reads both providers again. Inspect the CMS record, Discord descriptions and reservation before considering another write.

## When someone clicks Interested

```mermaid
flowchart TD
    I[ScheduledEventUserAdd] --> F[Human, future external guild event, no channel]
    F --> U{Official link with CMS marker?}
    U -->|Yes| L[Look up Luma by CMS ID]
    U -->|No| W[Consider approved links in description]
    L --> V[Choose verified Luma or website destination]
    W --> V
    V --> S[Confirm subscription still exists]
    S --> R[Reserve event and attendee]
    R --> D[DM with nonce and mentions disabled]
```

[The RSVP listener](../../apps/bot/events/rsvp-reminder.ts) prefers the marked source link at the end of the description and restricts outgoing links to recognized destinations. The public events site is the fallback. A closed DM is an accepted no-op. A missing acknowledgement leaves the reservation in place. Clicking Interested triggers directions to the registration page. Registration itself happens at the destination.

## Opening the room and linking a batch

```mermaid
flowchart TD
    F[Friday 20:00 invitation] --> T[Pin post and open dated photo thread]
    T --> B[Record Friday batch if archiving is enabled]
    B --> P[Invite photographers]
    A[Approved events_hack_night start] --> E{Event slug supplied?}
    E -->|Yes| V[Find published event and unique matching Friday thread]
    V --> C[Validate dashboard configuration]
    E -->|No| C
    C --> R[Set room emoji prefix]
    R --> D[Write dashboard version]
    D -->|Event requested| L[Bind batch and attach earlier media]
    B -.-> V
    X[Approved reset] --> M[Restore moon prefix]
```

[The photography job](../../apps/bot/schedules/hack-night-photography-thread.ts) removes the matching system pin notice and establishes the batch before the role ping when archiving is enabled. Early photos can be filed before anyone selects a CMS event.

[The agent actions](../../apps/agent/agent/lib/providers/events.ts) follow the [approval path](../agent/actions.md).

- `events_hack_night` accepts one emoji and a version for `start`. An optional slug must resolve to a published event. Linking requires exactly one active, unlocked, bot-owned public photo thread for this Friday with the expected saved batch and no conflicting event. A failed preflight leaves the room unchanged.
- The writer needs `VERCEL_API_TOKEN` and `DASHBOARD_GLOBAL_CONFIG`. It updates the prefix, checks the room again after an uncertain rename and writes the version without the leading `v`. It then saves the optional binding and attaches already archived images. A dashboard failure can leave a renamed room. A gallery failure can leave both room and version updated. Check each result separately. `reset` changes only the prefix.
- `events_image_drop` opens a dedicated image thread for a published event. It sends an invitation with an enforced nonce, checks the returned message, opens and verifies the public thread, then stores its event binding. If the thread exists but the link is unconfirmed, verify the binding before inviting uploads.

## Filing and withdrawing photos

```mermaid
sequenceDiagram
    participant D as Discord
    participant B as Bot
    participant R as Drop store
    participant M as Blob and CMS media
    participant G as Event gallery
    D->>B: Direct image attachments
    B->>R: Resolve trusted thread and batch
    loop Each image
        B->>M: Check batch, message and filename
        opt New file
            B->>D: Refresh author, attachment and eligibility
            B->>R: Verify binding is unchanged
            B->>M: Upload original and create media record
            opt Linked event
                B->>G: Attach returned media ID
            end
        end
    end
    B->>D: Report archive status and any gallery problem
    D->>B: Author or organizer reacts with cross mark
    B->>M: Delete images for that message in the batch
    B->>D: Remove archive check
    B->>G: Detach deleted IDs if linked
```

[The drop store](../../packages/events/image-drop.ts) binds a thread for 30 days and prevents redirection. [Handlers](../../apps/bot/events/image-drops.ts) check the exact bot-owned public thread and skip forwarded or ineligible messages. A matching Friday title can help reconstruct a missing batch for removal only. An upload always needs a stored binding.

The filename includes the message and attachment IDs, so a partial upload can resume file by file. [The CMS client](../../packages/events/cms.ts) writes the original and metadata separately from the gallery. Gallery updates read, modify and write a list of media IDs. Serialization is local to the process. A read after an uncertain write can verify the result.

A ✅ means the archive succeeded. A gallery refusal can still produce that check and a separate notice limited to one per thread per 30 days. A ❌ from the author or an organizer removes **all** archived photos on that message. The returned media IDs identify what to detach even if other people uploaded photos in the same batch.

## Midnight and cleanup

[The Friday 23:58 countdown](../../apps/bot/schedules/hack-night-countdown.ts) uses three timing probes to estimate edit lead, capped at a quarter charge of Lightning Time. It edits one heads-up over the final 16 charges and targets the final spark before midnight. Absolute deadlines keep later edits on schedule after a missed edit. Each write depends on continuing ownership.

[Sunday 18:00 cleanup](../../apps/bot/schedules/hack-night-cleanup.ts) looks for the dated bot pin and corresponding thread, including archived threads. It can credit the top five photographers using archived images, then locks and archives the thread.

Tests cover [public lookup](../../apps/agent/tests/public-events.test.ts), [calendar actions](../../apps/agent/tests/discord-events.test.ts), [audit](../../apps/agent/tests/event-audit.test.ts), [sync](../../apps/bot/tests/schedules/website-event-sync.test.ts), [reminders](../../apps/bot/tests/events/rsvp-reminder.test.ts), [room jobs](../../apps/bot/tests/schedules/hack-night.test.ts), [cleanup](../../apps/bot/tests/schedules/hack-night-cleanup.test.ts), [photo handling](../../apps/bot/tests/events/image-drops.test.ts) and [CMS writes](../../packages/events/tests/cms.test.ts).
