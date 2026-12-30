# Wack Hacker

## Environments

| Stage       | Git source                   | Vercel                                | Discord                                     |
| ----------- | ---------------------------- | ------------------------------------- | ------------------------------------------- |
| Development | Feature branches from `main` | Local Development and branch previews | No live bot credentials                     |
| Staging     | `staging`                    | Custom `staging` environment          | Wack Devver in #clankers and #p-wack-hacker |
| Production  | `main`                       | Production                            | Wack Hacker                                 |

Start each change from the latest `main`. Open a pull request against `main` and merge the candidate into `staging` to test it with Devver. Once verified, merge the reviewed pull request into `main`. GitHub triggers both deployments.

Production and staging use separate Discord tokens, ingress secrets, Redis, Turso and organizer computers. Some provider accounts are shared, so changes made through Devver can affect real services. Only production can publish to Commit Overflow.

## Workspace

The agent and bot connect to Discord independently using the same bot identity. The gateway runs as a separate process inside the agent workspace. Only the gateway calls Eve.

| Workspace            | Responsibilities                                                                                                                                                                                         | Tests                      | TLA+                                 |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------ |
| [Agent](apps/agent/) | [Eve](apps/agent/agent/) runs tools and scheduled work. The [gateway](apps/agent/gateway/) handles conversation, approvals and replies. Both use [lib](apps/agent/lib/) for context, policy and storage. | [Tests](apps/agent/tests/) | [9 models](apps/agent/verification/) |
| [Bot](apps/bot/)     | Commands, buttons, moderation, event jobs and the daily Buffer snapshot.                                                                                                                                 | [Tests](apps/bot/tests/)   | [2 models](apps/bot/verification/)   |

Keep code in the app that owns it. Use a package when both apps need the same capability. Shared integrations cover [Discord](packages/discord/), [badges](packages/badges/), [events](packages/events/), [Commit Overflow](packages/commit-overflow/) and [Buffer](packages/buffer/). Buffer imports the agent’s MCP client and database helpers directly. [I/O](packages/io/) contains Redis, JSON and error handling. [Verification](packages/verification/) supplies the test fixtures and model checker. Package tests live in the package’s own `tests/` folder.

Vercel reads [the deployment configuration](packages/agents/vercel.ts) from its existing project root. It builds Eve and two independent daemons. Each daemon holds its own Redis lease.

## Run locally

Use Bun 1.5 and Node 24. Copy [.env.example](.env.example) to `.env` and use a development Discord token and disposable data stores. Keep a development installation out of production publication channels.

```sh
bun install --frozen-lockfile
bun run dev
```

`bun run build` builds all three processes. `bun run start` runs their built outputs. Run `bun run dev` inside `apps/agent` for Eve and the gateway together or inside `apps/bot` for just the bot. The gateway and bot serve health checks on ports 8080 and 8081.

`bun run lint` enforces Oxray with warnings denied. `bun run format` formats the workspace. `bun run typecheck` uses TypeScript 7’s native compiler. `bun run verify` checks the TLA+ models with TLA-ts. `bun run test` runs the remaining Bun tests. Both commands work from the repository root or inside either app. Set `REDIS_TEST_URL` to a disposable loopback Redis instance for integration tests.

## Using Discord

The bot registers `/ping` and `/commit-overflow`. Mention Wack to check a project card, save an update, change reminders, look up an event or submit badge artwork in a workshop thread. Attach the badge SVG first and optional stamp SVG second. Workshop access needs a configured service and channel. Organizers can request Hack Night setup or reset, an image drop linked to a published CMS event, or a phack.rs short link in an authorized room.

Reply to an earlier message to select a conversation. A task can move into a thread. Use the approval buttons for a specific write. A plain “yes” never authorizes one.

See [architecture](docs/architecture.md), [conversation examples](docs/multiplayer.md), [agent verification](apps/agent/verification/README.md), [bot verification](apps/bot/verification/README.md) and [deployment](docs/community-migration.md).
