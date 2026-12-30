# Feed announcements and Buffer metrics

The bot announces newly published content from external feeds in Discord. It also records daily Buffer measurements for later organizer questions. A Buffer snapshot never feeds the Discord announcement queue.

## Feed polling

```mermaid
flowchart TD
    L[Acquire per-source Redis lease] --> Y[YouTube Atom]
    L --> B[PH blog RSS]
    L --> I[Instagram Graph]
    Y --> F[Normalize and validate source]
    B --> F
    I --> F
    F --> Q{Established checkpoint?}
    Q -->|First successful read| A[Record known IDs without posting]
    Q -->|Yes| P[Read overlap and check continuity]
    P -->|Gap| X[Stop for recovery]
    P -->|Valid| N[Sort, deduplicate and queue new posts]
    N --> R[Commit pending list and checkpoint together]
    R --> D[Separate minute delivery job]
```

[Registration](../../apps/bot/socials.ts) requires the fixed Socials channel in deployment scope and outside organizer exclusions. [The schedule](../../apps/bot/schedules/socials.ts) creates a poll every five minutes and delivery every minute **per source**. Production retains the historical namespace. Other installations include bot and destination. [The store](../../apps/bot/integrations/socials/store.ts) checks a 120-second source lease on writes.

1. [Feed adapters](../../apps/bot/integrations/socials/sources/feed.ts) verify the Purdue Hackers YouTube channel and blog host. [Instagram](../../apps/bot/integrations/socials/sources/instagram.ts) is conditional on account credentials. It verifies the account, uses a consistent token for a poll and follows cursors through the boundary page. [HTTP](../../apps/bot/integrations/socials/http.ts) bounds bodies to 4 MiB and uses a 15-second timeout.
2. [Polling](../../apps/bot/integrations/socials/poll.ts) records existing IDs on the first successful read. Subsequent checks overlap by up to seven days, bounded by baseline time. Rows are deduplicated and ordered oldest first. Old content returning to a feed cannot become a new announcement. Times more than five minutes in the future fail validation.
3. A rolling feed that no longer reaches the last check and shares no known ID needs recovery. A missing established queue also needs inspection. Starting a new baseline could silently lose pending content.
4. A successful save advances known IDs, pending entries and checkpoint together. Failure honors a provider retry interval or defers polling five minutes. The delivery task can continue draining its queue during a source outage.

## Discord delivery and crossposting

```mermaid
sequenceDiagram
    participant B as Bot
    participant R as Source queue
    participant D as Discord announcement channel
    B->>R: Load due entries under lease
    B->>D: Verify destination and permissions
    B->>R: Persist send attempt and nonce
    B->>D: Send post embed
    alt Acknowledgement lost
        B->>D: Find unique matching bot message in history
    else Acknowledged
        D-->>B: Message ID
    end
    B->>R: Reserve crosspost against message ID
    B->>D: Publish or verify existing publication
    B->>R: Remove only confirmed post
```

[Delivery](../../apps/bot/integrations/socials/deliver.ts) requires the expected public guild announcement channel and bot permissions to view, send, embed and read history. It processes at most ten due entries per pass. [Embeds](../../apps/bot/integrations/socials/embeds.ts) format provider-specific content. A completed send and a completed crosspost are separate facts.

[Recovery](../../apps/bot/integrations/socials/evidence.ts) checks author, destination, post identity and timing. The bot reserves before each network mutation. If the original send might have succeeded, it searches for unique evidence. An already-crossposted message can count as published. A prior ambiguous publication cannot justify a second publish call. Recovery reads are persisted and capped at four. Backoff grows from one minute to at most six hours before provider-specific delays. Exhausted entries stay available for inspection.

## Instagram credentials

```mermaid
flowchart TD
    E[Bootstrap token and account] --> R[Load matching Redis credential revision]
    R --> V[Verify account]
    V --> P[Reserve pending rotation]
    P --> G[Refresh with Graph]
    G -->|Confirmed| A[Store active token and expiry]
    G -->|Uncertain| H[Require credential recovery]
```

[Credential management](../../apps/bot/integrations/socials/credentials.ts) uses `INSTAGRAM_USER_ID` and `INSTAGRAM_ACCESS_TOKEN`. The daily 09:15 job checks whether a refresh is due. A new bootstrap selects its own state. The first refresh is scheduled after 25 hours. A successful refresh schedules the next at half the returned lifetime or 30 days, whichever comes first. The Redis state can contain live credentials. An unresolved pending rotation needs account verification and a fresh bootstrap before resuming. Keep token-bearing URLs and queue values out of incident reports.

## Buffer collection and analysis

```mermaid
flowchart TD
    C[09:00 UTC bot job] --> A[Validate account organizations over MCP]
    A --> P[Page through sent posts with metrics]
    P --> S[One Turso observation per organization and UTC date]
    S --> R[Organizer queries buffer_metric_snapshots]
    R --> F[Return observations and completeness]
    R --> T[Select a post and metric time series]
    R --> D[Optional private dataset]
    T --> G[render_chart on supplied rows]
```

[The bot registry](../../apps/bot/registry.ts) enables collection when `BUFFER_API_KEY`, `BUFFER_ORGANIZATION_IDS` and `TURSO_DATABASE_URL` are set. The [job](../../apps/bot/schedules/buffer-snapshots.ts) renews the writer and gives collection 240 seconds. [Buffer's MCP reader](../../packages/buffer/client.ts) checks that every account organization is allowed and requests sent posts in pages of 100. It prefers structured content and ignores the quota notice.

[Collection](../../packages/buffer/snapshots.ts) visits at most 20 pages per organization. A repeated post ID or page ceiling produces a partial collection. A stalled cursor is an error. Complete days are protected from replacement. Failed observations can be stored with empty data. The Buffer package imports the agent's MCP and database helpers, so those dependencies also matter in the bot image.

[The history tool](../../apps/agent/agent/lib/providers/buffer/metric_snapshots.ts) checks the configured organization and retrieves an inclusive timestamp range, ordered oldest first, 30 observations by default and 90 at most. It reads one extra row to detect truncation. The completeness flag requires a nonempty, untruncated set of complete rows. It does not check for a row on every calendar day. Missing post metrics are null. A snapshot is a cumulative reading at that instant. To estimate a change between dates, compare observed values for the same post and metric. Do not interpret a gap as zero or a post metric as account followers.

Tests cover [feed polling](../../apps/bot/tests/integrations/socials/poll.test.ts), [delivery](../../apps/bot/tests/integrations/socials/deliver.test.ts), [recovery](../../apps/bot/tests/integrations/socials/recovery.test.ts) and [credential rotation](../../apps/bot/tests/integrations/socials/credentials.test.ts).
