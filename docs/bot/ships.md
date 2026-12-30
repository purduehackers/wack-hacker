# Ships, checkpoints and project reactions

One message in `#ship` can create a discussion, receive reactions, appear in the Ships gallery and reach the Hack Night dashboard. Each destination has its own handler. If the dashboard is unavailable, Discord can still open the thread.

## Submission path

```mermaid
flowchart TD
    M[Message in ship or checkpoints] --> C[Check exact channel and scope]
    C --> V[Validate direct text, snapshots, URL and files]
    V -->|Invalid ordinary post| F[Refetch unedited original]
    F --> X[Remove and DM author with repost guidance]
    V -->|Valid ordinary post| T[Create discussion thread]
    V -->|Eligible post or bot mention| R[Select and apply reactions]
    T --> W[Optional WACKY celebration]
    R --> W
    V -->|Valid and eligible for mirror| P[Recheck public source]
    P --> H[Dashboard]
    P -->|Ship only| G[Ships gallery]
```

[Registration](../../apps/bot/ships.ts) selects the two channel IDs from [Discord constants](../../packages/discord/constants.ts), requires deployment scope and excludes organizer channels. [Submission validation](../../apps/bot/events/auto-thread.ts) looks for a URL or attachment on the post or forwarded snapshot. A ship also needs at least six words of explanation. The [word counter](../../apps/bot/utils/ship-post.ts) removes URLs and counts word-like segments containing a letter.

For an invalid, ordinary submission, the handler refreshes the post, checks the same author and channel, refuses edits and renews the writer before removal. It tries to DM the author their text and a way to repost. Text over 1,200 characters travels as `original-post.txt`. The author must reattach the files. A closed DM can leave the deletion without a private notice.

For eligible new posts the handler starts reactions and thread creation concurrently. The thread name uses the display name and a short title within 100 characters, with three days to auto-archive. WACKY members can get a celebration in the thread even if reaction selection fails. A bot-directed request can still get reactions, while conversation thread creation belongs to the gateway. The mirrors skip bot-directed messages.

## Picking three reactions

```mermaid
flowchart TD
    P[Direct and forwarded post] --> T[Strip URLs and bound caption]
    P --> I[Discord attachments and proxied media]
    I --> V[Sample video with ffmpeg]
    I --> J[Prepare stills with Sharp]
    V --> J
    T --> C[Score emoji catalog for text]
    J --> B[Score same catalog for images]
    B --> A[Rank weighted scores]
    C --> A
    A --> D[Remove weak and overlapping categories]
    D --> S[Fill remaining places from celebrations]
    S --> R[Renew lease before each Discord reaction]
```

1. [Media loading](../../apps/bot/events/post-emoji-images.ts) prioritizes direct and forwarded files over embed proxies. It bounds collection to ten images and prepares full-frame JPEGs. [Video extraction](../../apps/bot/events/post-video.ts) caps input at 32 MiB, writes a seekable temporary clip and asks ffmpeg for three frames with local file protocols only.
2. [Selection](../../apps/bot/events/post-emojis.ts) scores up to 8,000 caption characters and visual evidence separately with the [decision model](../../apps/bot/events/decision-model.ts). Catalog batches hold 128 candidates with concurrency three and a 20-second deadline. A failed batch cancels the selection instead of ranking an incomplete catalog.
3. An emoji must score at least two on one input. With both modalities the image score gets 75% and text 25%. One modality gets full weight when alone. Candidates sharing a [category](../../apps/bot/events/post-emoji-candidates.ts) with a selected reaction are skipped.
4. [Posting](../../apps/bot/events/post-reactions.ts) deduplicates choices and fills gaps from channel-specific reserves. An unknown emoji yields to another candidate. An ambiguous transport error can retry the same reaction once because the PUT is idempotent. Losing the lease stops the loop.

## Public mirrors

```mermaid
sequenceDiagram
    participant D as Discord
    participant B as Bot
    participant G as Ships
    participant H as Dashboard
    D->>B: Eligible public submission
    B->>D: Verify room, live message and any forward
    opt Ship and gallery key configured
        B->>G: Create by Discord message ID
    end
    opt Dashboard enabled
        B->>H: Post rendered content and visible embeds
        D->>B: Delayed preview changes
        B->>H: Refresh same ID with newer embed revision
    end
    D->>B: Original ship deleted
    B->>G: Remove matching gallery entry
```

[Mirror checks](../../apps/bot/events/ship-scope.ts) refetch the room and source. The room must be public to everyone and outside internal categories. The current author, text, edit time, attachment IDs, snapshot count, embed visibility and embed contents must match. A forwarded source must itself resolve to an allowed public channel and a live, unedited human original.

| Destination                                                  | Trigger and payload                                                                                                                                                                                | Recovery boundary                                                                                                                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Ships](../../apps/bot/events/emit-ship-message.ts)          | `SHIP_API_KEY` enables ship creation with author, avatar, first-line title, text and direct or forwarded image/video metadata.                                                                     | [Client](../../apps/bot/integrations/ships.ts) keys writes by Discord message. Ship deletion removes the matching entry. Already absent is acceptable.                            |
| [Dashboard](../../apps/bot/events/emit-dashboard-message.ts) | `PHACK_API_KEY` enables both rooms at `https://api.purduehackers.com/discord/bot`. The body contains message, channel, author, time, Markdown, HTML, attachment URLs, visible embeds and revision. | An update republishes when visible embeds change or prior state is partial. The listener supplies an increasing receive time. There is no paired dashboard deletion handler here. |

An alternate `PHACK_API_URL` disables this mirror unless the normalized origin matches the configured dashboard. A gallery record does not prove the dashboard accepted a post. Tests cover [ship validation](../../apps/bot/tests/ships.test.ts), [media selection](../../apps/bot/tests/events/post-emoji-images.test.ts), [ranking](../../apps/bot/tests/events/post-emojis.test.ts) and [reaction retries](../../apps/bot/tests/events/post-reactions.test.ts).
