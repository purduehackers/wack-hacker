# Deployment and troubleshooting

One Vercel project defines the Eve service and two persistent Discord clients.

## Environments

| Git source                 | Vercel environment                  | Discord                                     |
| -------------------------- | ----------------------------------- | ------------------------------------------- |
| Feature branch from `main` | Local Development or branch Preview | No bot credentials by default               |
| `staging`                  | Custom `staging` environment        | Wack Devver in #clankers and #p-wack-hacker |
| `main`                     | Production                          | Wack Hacker                                 |

Open a pull request against `main`. Merge the candidate into `staging` to test it with Devver. After verification, merge the reviewed pull request into `main`. GitHub triggers both deployments.

Production and staging use separate Discord identities, ingress secrets, Redis databases, Turso databases and organizer computers. Vercel Development uses staging data. Devver shares some provider accounts with production, so its actions can affect real services. Only production can publish to Commit Overflow.

To change Wack Devver access, edit `STAGING_WHITELIST` in the Vercel project's **staging** environment. Enter comma-separated Discord user IDs, then redeploy staging. A missing, empty or malformed list denies everyone. The usual channel and role checks still apply to listed users.

## Build and runtime topology

```mermaid
flowchart TD
    R[Workspace root and frozen lockfile] --> P[packages/agents/vercel.ts]
    P --> E[withEve service configuration]
    E --> A[Build in apps/agent]
    A --> O[Move service output under packages/agents]
    O --> V[Eve service]
    P --> G[Gateway Dockerfile]
    P --> B[Bot Dockerfile]
    G --> X[Gateway daemon in iad1]
    B --> Y[Community daemon in iad1]
    V -.->|EVE_SERVICE_URL binding| X
    X -->|Authenticated POST| V
    X --> D[Discord]
    Y --> D
    X --> L[(Redis gateway lease)]
    Y --> K[(Redis community lease)]
```

[The Vercel entry point](../../packages/agents/vercel.ts) resolves the agent package from its workspace name. The service installs at the repository root, builds Eve in `apps/agent` and moves `.vercel/output` into `packages/agents/.vercel/`. [Nitro configuration](../../apps/agent/nitro.config.ts) traces the virtual shell and packaged MCP dependencies. The gateway receives the service URL from this deployment. Both sides still need the same ingress secret.

| Workload | Build and runtime                                                                                                                       | Probe                                 |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Eve      | [Agent build](../../apps/agent/package.json) with channels, tools, connections and schedules                                            | Gateway's authenticated binding probe |
| Gateway  | [Bun image](../../apps/agent/gateway/Dockerfile), bundled `apps/agent/gateway/index.ts`, runs as `bun`                                  | HTTP `/live` on 8080                  |
| Bot      | [Bun image](../../apps/bot/Dockerfile), bundled entry with external Sharp, native packages copied, FFmpeg installed, Sharp load checked | HTTP `/live` on 8081                  |

The daemon configuration requests one instance of each in `iad1`, 1 GiB each, a 20-second initial probe delay and 30 seconds of termination grace. Their independent Redis leases handle overlap during replacement. Both may see the same Discord message.

[CI](../../.github/workflows/ci.yml) checks pull requests and pushes to `main` and `staging`. After formatting, lint, types, model checks, application tests and workspace build, CI builds both images with the repository root as the context. Reproduce the image builds locally with a running Docker engine.

```sh
docker build -f apps/agent/gateway/Dockerfile .
docker build -f apps/bot/Dockerfile .
```

## Readiness

```mermaid
sequenceDiagram
    participant D as Daemon
    participant R as Redis
    participant C as Discord
    participant E as Eve
    D->>D: Start liveness endpoint and parse settings
    D->>R: Claim writer token
    D->>C: Login and verify application and guild
    D->>R: Renew before attaching listeners
    alt Gateway
        D->>E: Authenticated read of synthetic session
        E-->>D: lost
        D->>R: Sweep pending deliveries
    else Bot
        D->>C: Compare and synchronize guild commands
        D->>D: Start scheduler clock
    end
```

Check these signals in order after a configuration change.

1. **Check the process.** `/live` returns `alive` or `draining`. A process waiting without credentials also returns `alive`. Invalid settings log field paths. A matching credential pair is needed to proceed to login.
2. **Check ownership.** Confirm the correct application ID, store and expected writer for each daemon. A waiting successor polls for ownership. Let an existing valid lease expire or release normally.
3. **Check the Discord connection.** `Discord ready` identifies the gateway. `Discord bot ready` identifies the community bot. Confirm the intended room scope. A count of one may represent the default wildcard internally.
4. **Check the service binding.** [The probe](../../apps/agent/gateway/work.ts) calls the authenticated `read` operation with synthetic coordinates and session `binding-check`. The expected `lost` response produces `Eve binding verified` without queuing a turn. A failed check warrants inspection of URL, secret, redirects and service availability. A successful check still leaves model and provider access untested.
5. **Check the bot registry.** Look for `Bot commands synchronized` or `Bot command registration failed`. Sync runs as a tracked task, so the ready log can precede it. Check optional feature registration against [the bot registry](../../apps/bot/registry.ts) and configured channels.

## Shutdown and handoff

[Gateway drain](../../apps/agent/gateway/index.ts) stops admission, renews ownership and waits up to 20 seconds for active listeners and delivery work. [Bot tasks](../../apps/bot/lifecycle.ts) wake sleeping loops on shutdown and drain tracked jobs. Destroying the Discord client and releasing the matching token completes a clean handoff. An expired writer cannot release a successor's lease. A provider request already in flight can still complete.

Before changing versions, check compatibility of the [wire operations](../../apps/agent/lib/wire.ts), pending job shape, card revisions, Redis keys and [schema](../architecture/storage.md). A rollback can bring an older reader back while newer receipts remain. Preserve outstanding records and check whether that version can interpret them.

## Diagnose a missing result

| Observation                                | First checks                                                                        | Subsystem                                                                |
| ------------------------------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Both processes healthy, no chat            | No-login logs, guild identity, parent scope, message content, writer                | [Attention and routing](../agent/multiplayer.md)                         |
| Short replies work, research stalls        | Binding result, queued phase, session and turn, credentials                         | [Eve request lifecycle](../agent/eve.md)                                 |
| An answer disappeared after a restart      | First message ID, pending phase, age and outcome, destination permissions           | [Delivery recovery](../agent/delivery.md)                                |
| Card closed, provider state unclear        | Call ID, approver, action status, matching provider object                          | [Reconciliation](../agent/actions.md)                                    |
| A tool is missing                          | Session type, role, configuration, method policy and resource target                | [Provider inventory](../integrations/providers.md)                       |
| Search returned less than expected         | Scope, opt-in archive, current Discord access and source edits                      | [History](../agent/history.md)                                           |
| A reminder did not post                    | Determine the scheduler first, then inspect policy, local minute, claim and opt-out | [Agent routines](../agent/schedules.md) or [bot jobs](../bot/runtime.md) |
| An upload has a check but no gallery entry | Batch binding, event ID, media ID and gallery attachment                            | [Photo pipeline](../bot/events.md)                                       |
| Conversation works, commands fail          | Community lease, application ID, sync result, interaction age                       | [Command dispatch](../bot/runtime.md)                                    |

Record the affected IDs, timestamps with timezone, workload, phase and last acknowledged boundary. For a missing provider response, inspect the remote object before issuing another mutation. Keep secrets, raw messages, attachment URLs and provider response bodies out of shared logs.
