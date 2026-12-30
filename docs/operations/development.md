# Local development

Start from the repository root. The [toolchain](../../.github/actions/setup/action.yml) pins Bun 1.5.0 and [Node 24](../../.node-version). Install FFmpeg for media tests and Redis for coordination tests. Bun runs the workspace scripts. Eve's build also needs the Node toolchain.

## Development processes

```mermaid
flowchart TD
    D[Local checkout] --> I[Frozen install]
    I --> T[Offline checks]
    I --> L[Daemon liveness with empty credentials]
    I --> C[Configured development]
    T --> V[Model checks and command dry run]
    T --> R[Application tests with disposable Redis]
    C --> E[Eve dev server]
    C --> G[Gateway on port 8080]
    C --> B[Community bot on port 8081]
    G -->|Authenticated requests| E
    B -->|On login| S[Guild command synchronization]
```

### Run the suite without provider credentials

```sh
bun install --frozen-lockfile
bun apps/bot/register-commands.ts
bun run lint
bunx oxfmt --check .
bun run typecheck
bun run verify
```

Running the [command registration script](../../apps/bot/register-commands.ts) without arguments validates the command definitions locally. The [agent](../../apps/agent/verification/README.md) and [bot](../../apps/bot/verification/README.md) verification suites exercise finite models and registered traces.

For the full suite, start a **disposable** Redis instance in a separate terminal on an unused port. This example disables persistence.

```sh
redis-server --bind 127.0.0.1 --port 6389 --save '' --appendonly no
```

In the original terminal, run the suite against that Redis instance.

```sh
REDIS_TEST_URL=redis://127.0.0.1:6389 bun test
bun run build
```

[Redis fixtures](../../packages/verification/redis.ts) require a loopback `redis://127.0.0.1` URL. `REDIS_TEST_URL` is separate from the live `REDIS_URL`. `bun test` discovers both model suites and application tests. [CI](../../.github/workflows/ci.yml) splits these into `bun run verify` and `bun run test`. The [schema check](../architecture/storage.md#check-migrations-locally) uses an in-memory database.

### Focused tests

```sh
bun test ./apps/agent/tests/parity.test.ts
bun test ./apps/agent/tests/access.test.ts ./apps/agent/tests/policy.test.ts
bun test ./apps/bot/tests/schedules/website-event-sync.test.ts
REDIS_TEST_URL=redis://127.0.0.1:6389 bun test ./apps/bot/tests/machines
```

[Parity tests](../../apps/agent/tests/parity.test.ts) compare active command signatures with a [historical fixture](../../apps/agent/tests/fixtures/production-features.json). Only the [current command builders](../../apps/bot/register-commands.ts) determine which commands are registered.

### Check daemon startup without login

Run each line in a separate terminal with ports 8080 and 8081 available. Both credentials are explicitly empty to keep these processes in the waiting branch.

```sh
DISCORD_BOT_CLIENT_ID='' DISCORD_BOT_TOKEN='' bun apps/agent/gateway/index.ts
DISCORD_BOT_CLIENT_ID='' DISCORD_BOT_TOKEN='' bun apps/bot/index.ts
```

```sh
curl -i http://127.0.0.1:8080/live
curl -i http://127.0.0.1:8081/live
```

Both should print a no-login message in their logs and return `200 alive` for `/live`. Other paths return 404. Stop each with Ctrl-C. Supplying only one credential selects configuration validation and fails startup.

## Connect a development application

**The bot applies guild command changes on startup.** The [synchronizer](../../apps/bot/register-commands.ts) creates or updates the active definitions and can remove the retired `badge`, `privacy`, `hack-night`, `image-drop` and `phack` commands for that application. A channel allowlist limits participation. Command synchronization still targets the whole configured guild.

Use a dedicated development application in the [configured Purdue Hackers guild](../../packages/discord/constants.ts), selected test parent IDs and separate development stores. A second process using the same application and Redis competes for the same lease. A second Redis store with that same application can allow two writers.

1. Put the settings you need from [the example environment](../../.env.example) in `.env` at the repository root and run `bun --env-file=.env run dev`. This shares the values across both app directories. You can also export the values in your shell. Leave unused optional settings unset. Empty values can override a default.
2. Ensure both clients have the intents requested by [the gateway](../../apps/agent/gateway/index.ts) and [the bot](../../apps/bot/index.ts), including Message Content, guild messages, reactions and scheduled events. Match channel permissions to each feature. Both clients verify the application and guild before attaching listeners.
3. Match `EVE_SERVICE_URL` to the local Eve server. The [gateway binding probe](deployment.md#readiness) checks the URL and shared secret without starting a turn.

| Setting                                      | Consumers and interpretation                                                                                                                                                |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_BOT_CLIENT_ID`, `DISCORD_BOT_TOKEN` | Matching application ID and token for both daemons. Eve needs the corresponding identity for Discord tools, live checks and scheduled work.                                 |
| `REDIS_URL`                                  | `redis:` or `rediss:` for the daemons. Share with the agent features that exchange cards, markers or claims.                                                                |
| `AGENT_INGRESS_SECRET`                       | Dedicated random secret of at least 32 characters, identical in the gateway and Eve.                                                                                        |
| `EVE_SERVICE_URL`                            | Eve defaults to `http://127.0.0.1:2000` in development. Match the port Eve prints if you override it. Other hosts require HTTPS. Deployment provides a service binding.     |
| `DISCORD_CHANNEL_IDS`                        | Comma-separated parent snowflakes. Omission allows the guild subject to permissions. Explicit blank and literal `*` fail validation. Threads inherit their parent.          |
| `ORGANIZER_CHANNEL_IDS`                      | Bot's private-room list. Each must be in scope. Keep public publishing destinations out of this list.                                                                       |
| `WACK_CHANNEL_POLICY`, `WACK_ROUTINES`       | [Channel policies and routine plans](../agent/schedules.md#enable-a-channel-deliberately) are JSON objects keyed by parent. Empty objects disable initiative.               |
| `AI_GATEWAY_API_KEY`                         | Model access for local development when using an API key. Login and liveness checks do not exercise inference.                                                              |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`     | SQL-backed actions, workspaces, memory, files, reminders and provider snapshots. Apply [migrations](../architecture/storage.md) to the intended development database first. |

The parsers for [gateway settings](../../apps/agent/gateway/settings.ts) and [bot settings](../../apps/bot/settings.ts) are independent.

## Run the selected processes

| Command from the repository root         | Starts                                                       |
| ---------------------------------------- | ------------------------------------------------------------ |
| `bun run dev`                            | All three processes in development mode                      |
| `(cd apps/agent && bun run dev:eve)`     | Eve only                                                     |
| `(cd apps/agent && bun run dev:gateway)` | Discord gateway in watch mode                                |
| `(cd apps/bot && bun run dev)`           | Community bot in watch mode, including command sync on login |
| `bun run build`                          | Eve output, bundled gateway and bundled bot                  |
| `bun run start`                          | All three from built output                                  |

A useful first integration check is a short mention in the scoped parent followed by a request requiring a public lookup. The first can finish inside the gateway. The second should exercise Eve and return to the same requester. Test `/ping` separately to exercise the bot. Each produces a visible Discord interaction. Use the offline checks above when you only need to validate code.
