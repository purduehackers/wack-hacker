# Publishing, research and communication

A single request can involve several independent effects. For example, an organizer might ask for copy from Notion, artwork from Figma, a website event, and an email to attendees. Wack Hacker checks each source and each proposed write separately.

## Reading a design or a document

```mermaid
flowchart TD
    R[Organizer request] --> F[Figma HTTP connection]
    R --> N[Notion packaged server]
    F --> A[Read allowlisted file or node context]
    N --> S[Convert eligible advertised schemas]
    S --> B{Requested method}
    B -->|Read| P[Retrieve page, block or data source]
    B -->|Change| V[Review specific page or block operation]
    V --> W[Run with provider credentials]
    W --> H[Check identified object and errors]
    A --> E[Limited model evidence]
    P --> E
    H --> E
```

[The Figma connection](../../apps/agent/agent/connections/figma.ts) uses the configured MCP token. Its [seven methods](catalog.md#figma) read comments, design context, FigJam, libraries, metadata, screenshots and variable definitions. A screenshot can inform an answer. Publication of a usable asset requires its own supported [file or media path](../agent/files.md).

[The Notion adapter](../../apps/agent/agent/lib/providers/stdio.ts) resolves the packaged CLI, lists schemas with an eight-second deadline and accepts allowlisted object schemas it can convert. It caches usable definitions. A call opens a new process with the integration token, uses a 20-second tool timeout and prefers structured content over parsed text. An unsuccessful discovery can be retried later.

Search first to identify the actual page or data source. A page ID and a child block ID address different resources. The [Notion policy](catalog.md#notion) distinguishes reading child blocks, editing page Markdown and deleting a block. For a successful write, the acknowledgement needs an identified object without an error. Check the original object before repeating an uncertain edit.

## Payload and Buffer

```mermaid
flowchart TD
    A[Source material] --> C{Destination}
    C -->|Payload| M[CMS MCP operation]
    M --> S[Validate ID, scope and send flags]
    S --> W[Approve exact record change]
    W --> V[Verify returned document ID]
    C -->|CMS image| U[Fetch HTTPS image and upload to media collection]
    U --> I[Media record ID]
    I -.-> W
    C -->|Social| B[Buffer account organization check]
    B --> O[Select channel and proposed content]
    O --> P[Review idea, template or post operation]
    P --> H[Verify post, idea or success response]
    H -.-> T[Independent daily metrics collection]
```

1. [CMS scope](../../apps/agent/agent/lib/providers/scope.ts) rejects sensitive credential and file-control fields recursively. Updates and deletes require a document ID and no `where` clause. [Member event discovery](../bot/events.md#event-discovery) has its own fixed query. An organizer can use a broader set of [document methods](catalog.md#payload-cms).
2. [Blast detection](../../apps/agent/agent/lib/providers/policy.ts) inspects `send` at the top level and under `data` for email and event creates or updates. An email update can reuse a saved send setting. Set `send` to false for draft edits. For a send, include the event, subject and body for requester review. The CMS generates its own event reminder. The card identifies the event and its subscribers. A returned document must match the requested ID when one was supplied.
3. [CMS media upload](../../apps/agent/agent/lib/providers/cms/upload_media.ts) uses a separate API key. The input includes an HTTPS image URL and alt text, with optional filename, source, batch and Discord identifiers. The fetch refuses redirects. A created media record can subsequently be referenced in a document. Adding a photo to an event gallery is a separate change.
4. [Buffer](../../apps/agent/agent/connections/buffer.ts) checks the account against [configured organizations](../../packages/buffer/client.ts) and checks any supplied organization ID. Idea creation, template updates and asset uploads need no card. Creating or editing a post uses destructive review. Deleting a post or template additionally requires admin scope. An acknowledged post can be scheduled for later.
5. [Metrics collection](../bot/socials.md#buffer-collection-and-analysis) pages through sent posts under its own clock. A saved post and a measured post are different milestones. Use snapshot time, post ID and completeness when reporting changes.

## Email and broadcast receipts

```mermaid
flowchart TD
    H[Hunter lookup] --> I[Resolve and verify intended address]
    I --> D[Review recipients, content and provider]
    D --> R[Resend send method]
    D --> C[CMS blast]
    D --> F[Cloudflare mail]
    R --> O[Check ID and response details]
    C --> O
    F --> O
    O -->|Provider accepted or queued| A[Accepted]
    O -->|Delivery explicitly established| Y[Delivered]
    O -->|Insufficient or conflicting evidence| U[Unknown]
    O -->|Explicit Resend rejection or cancellation| X[Failed]
```

[Hunter](../../apps/agent/agent/connections/hunter.ts) sends its API key as a header. Email count, domain search, email finder and email verifier use organization read access. Saving leads requires separate review. A found address is only evidence for the lookup. Verify the intended person and recipient set before requesting a send.

[Resend](../../apps/agent/agent/connections/resend.ts) can look up contacts or prepare a broadcast draft without a review. Single and bulk sends require the requester to approve a [draft preview](../../apps/agent/agent/lib/providers/review.ts) with recipients, subject and message. The [Cloudflare email endpoint](https://developers.cloudflare.com/api/email-sending/methods/send/) also uses requester review.

Wack loads a [saved broadcast](https://resend.com/docs/api-reference/broadcasts/get-broadcast) by ID or dashboard link. The card shows the audience ID and the [segment name](https://resend.com/docs/api-reference/segments/get-segment) when available. The approval fingerprint covers the audience ID, sender, subject and body. Wack checks the draft again at approval and before dispatch. A changed draft invalidates the approval.

Cancel uses the original card even when Resend is unavailable. A replacement worker can replay that decision without sending the broadcast. Provider acceptance does not establish delivery.

[Receipt classification](../../apps/agent/agent/lib/providers/receipt.ts) inspects nested errors, bounces, rejected recipients and delivery details.

| Response evidence                                                  | Interpretation                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Resend send acknowledged with ID, no adverse result or draft state | Accepted unless there is explicit evidence of delivery                                |
| CMS document acknowledgement with blast requested                  | Require affirmative sent, accepted or delivered evidence                              |
| Cloudflare success with message ID and a nonempty queue            | Accepted. A nonempty delivered list with no queued recipients can establish delivery. |
| Explicit rejected or cancelled Resend send                         | Failed                                                                                |
| Missing ID, contradictory responses or a nested failure            | Can leave the operation unknown. Reconcile the original request first.                |

A confirmed SQL record carries a provider, stage and digest. It can describe acceptance. To answer “Did it arrive?”, inspect the delivery stage and any subsequent provider evidence.

## Discord administration and media

```mermaid
flowchart TD
    Q[Discord action] --> S{Which adapter owns it?}
    S -->|Announcement, topic or member role| G[Gateway effect writer]
    S -->|Role position| P[Local Discord REST adapter]
    S -->|Media-bearing method| M[Adapt server schema to URL input]
    S -->|Other allowed method| H[Discord MCP]
    M --> T[Check destination, guild and target ownership]
    H --> T
    T --> A[Apply current decision and review]
    A --> B[Prepare media at invocation when needed]
    B --> C[Check provider acknowledgement]
    P --> C
    G --> D[Verify effect using Discord evidence]
```

[The general connection](../../apps/agent/agent/connections/discord.ts) delegates message history and the calendar to specialized projections. Channel reads can require history checks on every requested channel. [Target validation](../../apps/agent/agent/lib/providers/discord.ts) examines explicit channel IDs, automation action metadata, webhook ownership and invite channels. Organizer requests can address additional guild channels. Generic operations cannot supply topic changes or rewrite permission grants.

The Discord adapter derives local schemas for nine media-capable methods. It removes caller control over guild ID and permission fields. Look up `discord_create_emoji` under `discord__create_emoji` in the [policy index](catalog.md#discord). The same naming rule applies to sticker creation, creating or editing events, roles and webhooks, and updating the guild. Registration requires matching read-only annotations and a usable schema.

At execution the adapter checks targets again and resolves URL fields from approved Discord media hosts or public Vercel Blob. It rejects redirects and checks MIME type and body length. Sticker files are capped at 512 KiB. Other image fields are capped at 8 MiB. It converts bytes into the provider's file object or data URL only at invocation.

[Role positioning](../../apps/agent/agent/lib/providers/lib/discord/roles.ts) uses a local REST call with a positive position and an eligible role ID, then looks for the role in the response. [Member role assignment, announcements and topics](../agent/actions.md#discord-announcements-topics-and-roles) use the gateway's own effect and recovery paths.
