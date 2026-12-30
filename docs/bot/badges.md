# Badge workshop

A designer mentions Wack Hacker in a public thread under the badge workshop, attaching the badge SVG first and an optional stamp SVG second. Wack Hacker keeps one status reply for that submission. The badge service owns artwork parsing, review and publication. The bot delivers access links privately.

## Submission and status

```mermaid
sequenceDiagram
    participant D as Designer
    participant G as Agent
    participant R as Queue
    participant W as Badges
    participant B as Bot
    D->>G: Mention with one or two SVGs
    G->>D: Request approval
    D->>G: Approve
    G->>G: Verify source and SVGs
    G->>D: Post pending status reply
    G->>R: Track submission and reply
    G->>W: Submit original attachment metadata
    G->>W: Read current review
    G->>D: Refresh status reply
    loop While tracked
        B->>R: Claim due reviews
        B->>W: Read review status
        B->>D: Edit same reply if needed
    end
```

[Configuration](../../packages/badges/settings.ts) requires an HTTPS origin in `BADGES_URL`, a non-whitespace `BADGES_API_SECRET` of at least 32 characters and a permitted workshop parent. `BADGES_CHANNEL_ID` has a built-in default when omitted. [Integration setup](../../packages/badges/delivery.ts) rejects reuse of ingress or bot credentials. Eve and the bot must agree on the workshop, identity and Redis store.

1. [The submission tool](../../apps/agent/agent/lib/providers/badge.ts) accepts an empty argument object. It uses the authenticated source, requester and original channel to fetch the Discord post after approval. The current thread must be the workshop child where the user submitted the request.
2. Every attachment must be a nonempty SVG of at most 2 MiB, with a supported Discord attachment URL and safe filename. The service validates the actual artwork. The generic [workspace upload list](../agent/files.md) is unrelated to SVG acceptance.
3. The adapter sends a nonce-bound pending reply and checks its author, ID, timestamp and thread. It records the receipt in a Redis sorted set **before** sending artwork metadata. The tracking entry needs neither an artwork URL nor a private claim token.
4. [Service calls](../../packages/badges/service.ts) reject redirects and validate returned IDs, steps and URLs. A definitive rejection can update the reply and retire tracking. A timeout can mean the draft was created. The next operation is a status read.
5. [The bot schedule](../../apps/bot/schedules/badges.ts) runs every minute. The first queued recheck is due after two minutes. Claims move entries forward before network work and slow checks for older drafts. A service 404 during the first five minutes can still be a pending upload. A newer submission, foreign or deleted reply, completed matching revision or age over 30 days can retire the old entry. Polling never resubmits artwork.

## Opening the workshop

```mermaid
flowchart TD
    R[Bot-authored status card] --> C[Check thread, source, review ID and footer version]
    C --> D{Button purpose}
    D -->|Draft| A[Match original designer]
    D -->|Handoff| B[Fetch current Badger or organizer role]
    A --> W[Request scoped workshop claim]
    B --> W
    W --> V[Validate origin and refresh membership]
    V --> P[Ephemeral sign-in link]
    P --> I[Purdue Hackers ID and workshop]
    I --> S[Service reports new status]
    S --> R
```

[Controls](../../packages/badges/access.ts) encode purpose, review UUID and version. The public footer binds the displayed version. [Dispatch](../../apps/bot/framework/dispatch.ts) checks the application and original bot post and claims the interaction once. The handler defers privately, resolves the designer from the referenced source or original command metadata, and verifies the clicker's entitlement. A handoff requires a current Badger or organizer role. The server-issued link is checked against the configured workshop origin and only appears in the ephemeral response.

| Workshop step | Meaning in Discord                                                    |
| ------------- | --------------------------------------------------------------------- |
| `draft`       | Designer can open the draft for review.                               |
| `confirmed`   | Artwork is confirmed and a Badger or organizer can handle production. |
| `publishing`  | Publication is underway. Keep tracking.                               |
| `error`       | A Badger needs to investigate production.                             |
| `done`        | Show the validated phack.rs cutting-files link and remove controls.   |

If a button fails, compare its footer with the current review and check the clicker's live role. If a submission times out, inspect the existing status reply and service record by source ID before sending another. Tests cover [private access](../../packages/badges/tests/access.test.ts), [service responses](../../packages/badges/tests/service.test.ts) and [polling recovery](../../apps/agent/tests/badge-delivery.test.ts).
