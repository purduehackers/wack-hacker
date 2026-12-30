# How Wack Hacker fits together

The conversation gateway and community bot share one Discord identity. Each holds a separate Redis lease. Eve runs longer tasks and stores the history of each turn.

## Who owns each event?

```mermaid
flowchart TD
    D[Purdue Hackers Discord] --> G[Conversation gateway]
    D --> B[Community bot]
    G --> I[Attention and routing]
    I -->|Short reply| P[Gateway delivery]
    I -->|Longer task| E[Eve service]
    E -->|Progress and results| P
    E --> T[Tools and providers]
    G --> A[Scheduled initiative]
    A --> P
    B --> C[Commands and events]
    B --> J[Local schedules]
    C --> O[Bot actions]
    J --> O
    O --> X[Discord or external services]
    P --> X
    T --> X
```

| Input                                                           | Owner                                                                                               | Next step                                                       |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Leading mention, addressed reply or conversational continuation | [Gateway intake](../agent/multiplayer.md)                                                           | Decide whether to respond, observe, clarify or start work       |
| Reply to a recorded question                                    | [Gateway and Eve](../agent/eve.md)                                                                  | Match requester, prompt, session and turn before accepting text |
| `wack:` review button                                           | [Gateway interaction](../agent/actions.md)                                                          | Recheck actor, claim the approved operation and resume the turn |
| `/ping`, `/commit-overflow` or `badge:` button                  | [Community bot](../bot/runtime.md)                                                                  | Claim the interaction and dispatch to a registered handler      |
| Ship, voice note, event subscription or project marker          | [Bot registry](../../apps/bot/registry.ts)                                                          | Run each eligible handler under its own scope and claim         |
| Scheduled task                                                  | [Agent routines](../agent/schedules.md) or [bot clock](../bot/runtime.md#clock-and-schedule-claims) | Determine which clock and receipt own the occurrence            |

One Discord message can produce several effects. A project post addressed to Wack Hacker can earn reactions from the bot while the gateway owns its conversational reply. One writer per responsibility is the rule tested by [the ownership model](../../apps/bot/verification/README.md).

## Runtime boundaries

```mermaid
flowchart TD
    subgraph App[Vercel project]
        G[Gateway daemon] <-->|POST /discord| E[Eve service]
        B[Bot daemon]
    end
    B -->|Bot lease| R[(Redis)]
    G -->|Jobs and lease| R
    E -->|Feature state| R
    B -->|Metrics| S[(Turso)]
    G -->|Receipts| S
    E -->|Durable state| S
    E --> V[Blob storage]
    G -->|Reply files| V
    E --> W[Eve history and sandbox]
```

[The deployment](../operations/deployment.md) binds the gateway to Eve. The bot runs independently of this HTTP conversation path. A broken binding can leave slash commands available. A Redis outage can affect both Discord clients because each needs to prove ownership. Optional provider configuration controls which additional features are reachable.

The [gateway ledger](../../apps/agent/gateway/ledger.ts) persists an unfinished Discord job. Eve keeps the sequence of model runs and tool interactions. [SQL records](storage.md) retain decisions, evidence and effect receipts. None alone can prove both provider success and Discord delivery.

| Identifier                        | Meaning and use                                                                                               |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Parent ID                         | Deployment scope, channel policy and routine destination. A public thread inherits its parent.                |
| Source ID                         | First message in the request. Used for gateway admission, Eve idempotency and the final reply nonce.          |
| Branch                            | Bounded set of reply relationships. Several speakers can share one discussion.                                |
| Owner and destination             | Which person's task is active and where its result may appear. Shared discussion does not transfer control.   |
| Session address                   | Parent, thread or in-place destination, owner and organizer context. A change can select a different history. |
| Turn ID                           | One admitted request in the session. A paused turn can span multiple runs.                                    |
| Call and interaction IDs          | A particular tool invocation and the human decision or answer it awaits.                                      |
| Action ID and provider receipt    | The approved operation and evidence for the stage the provider acknowledged.                                  |
| Occurrence ID or local job minute | Independently deduplicates scheduled work. Neither identifies a conversational turn.                          |

## Buffer metrics to Discord chart

Suppose an organizer asks, “How did our latest Buffer posts perform this week? Make a chart.” The request depends on work the community bot may have completed hours before the conversation.

```mermaid
sequenceDiagram
    participant D as Discord
    participant G as Gateway
    participant E as Eve
    participant S as Turso
    participant F as File store
    Note over S: Bot saves daily snapshots
    D->>G: Request chart
    G->>G: Check owner and admit job
    G->>E: Start with source and context
    E-->>G: Pending session
    E->>S: Read scoped metrics
    S-->>E: Rows and completeness
    E->>F: Stage chart files
    G->>E: Poll turn
    E-->>G: Answer and receipts
    G->>F: Check scope and fetch files
    G->>D: Recheck access and post
    D-->>G: Acknowledge reply
```

1. The [bot collector](../bot/socials.md#buffer-collection-and-analysis) checks account scope, pages through sent posts and records daily observations. Missing observations can limit the comparison. A live Buffer list is a separate source.
2. [Intake](../agent/multiplayer.md) groups the speaker's messages, chooses the branch and refreshes permissions. The gateway admits the source before starting Eve. It can keep the request in place or promote it to a public thread.
3. [Eve](../agent/eve.md) receives a scoped identity and rebuilds usable conversation context. The [provider layer](../integrations/providers.md) checks capabilities, organization and configuration. The metric tool can retrieve a post series or stage a dataset.
4. [Chart generation](../agent/files.md) renders supplied rows. Inspect the period and missing observations before interpreting a change. [Workspaces](../agent/workspaces.md) can support a separate analysis step if the request needs computation.
5. [Delivery](../agent/delivery.md) resolves the scoped output files and checks evidence and permissions again. Once posted, the attachment is visible to everyone with access to the destination, even when the original file is in private storage.

## Approval and publication of a Buffer post

Suppose the same person then asks Wack Hacker to post the chart to a Buffer channel. The earlier request authorized a read and a reply file. A social post has a new destination and an external audience.

```mermaid
flowchart TD
    Q[Requested social post] --> M{Usable media already available?}
    M -->|No| A[Prepare eligible attachment or media ID]
    A --> P[Review publish_media and verify public URL]
    M -->|Yes| T[Select organization, channel and content]
    P --> T
    T --> C[Create proposal with exact Buffer arguments]
    C --> H[Eligible second reviewer decides]
    H -->|Decline or expire| X[Close without dispatch]
    H -->|Approve| R[Refresh actors and target, reserve SQL action]
    R --> O[Invoke Buffer once]
    O -->|Evidence| S[Record confirmed stage]
    O -->|Unclear| U[Keep unknown and reconcile]
    S --> D[Close card and return status]
    U --> D
```

The [public media path](../agent/files.md#explicit-public-media) accepts a suitable source attachment or media record. A reply-file receipt cannot stand in for one. Media publication and [Buffer post creation](../integrations/publishing.md#payload-and-buffer) each need their own review. If publication succeeds and the post is declined, the first operation remains in effect. An accepted post can still be waiting for its scheduled publication time.

[Authorization](authorization.md) determines the eligible requester and reviewer from the effective operation. [The approval protocol](../agent/actions.md) binds that decision to one invocation. After a timeout, investigate the original action and provider state before attempting another write.

## Integration map

```mermaid
flowchart LR
    A[Eve tools] --> R[Research and design]
    R --> H[Discord history, Alexandria, Exa, Figma and Notion]
    A --> O[Organization and infrastructure]
    O --> I[GitHub, Linear, Sentry, Vercel and Cloudflare]
    A --> C[Outreach and publishing]
    C --> P[Hunter, Resend, Payload, Buffer and phack.rs]
    A --> F[Community actions]
    F --> K[Badges, Commit Overflow and events]
    B[Community bot] --> F
    B --> S[Public feeds and mirrors]
    S --> X[Ships, dashboard, image archive and social feeds]
    B --> M[Message processing]
    M --> N[Voice transcription and project reactions]
```

Some providers have distinct clients for separate purposes. A public GitHub preview fetches anonymously. An organization lookup uses an installation credential. The bot can collect Buffer metrics while an agent answers from the stored observations. Website event sync and a Discord calendar audit can look at the same listings and have different authority to write.

| Shared boundary                            | What crosses it                                                                              | Code                                                                                                                                                     |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discord                                    | Guild identity, role and channel IDs, permission snapshots, mention handling and nonce rules | [packages/discord](../../packages/discord/)                                                                                                              |
| Service calls                              | JSON and error handling, Redis serialization and shared failures                             | [packages/io](../../packages/io/)                                                                                                                        |
| [Badge workshop](../bot/badges.md)         | Submission state from the agent, status polling and buttons in the bot                       | [packages/badges](../../packages/badges/)                                                                                                                |
| [Project forum](../bot/commit-overflow.md) | Save grants, preferences and card formatting                                                 | [packages/commit-overflow](../../packages/commit-overflow/)                                                                                              |
| [Calendar and gallery](../bot/events.md)   | Dates, CMS client, public event validation and image-drop bindings                           | [packages/events](../../packages/events/)                                                                                                                |
| [Social analytics](../bot/socials.md)      | Allowed organizations, MCP reads and snapshot persistence                                    | [packages/buffer](../../packages/buffer/)                                                                                                                |
| Verification                               | TLA+ runner, Redis fixtures and trace checks                                                 | [packages/verification](../../packages/verification/), [agent](../../apps/agent/verification/README.md) and [bot](../../apps/bot/verification/README.md) |
