# Wack Hacker

Purdue Hackers uses one Discord identity per environment. Wack Devver is for development and Wack Hacker is for production. Two Bun daemons log in independently with that environment’s bot token.

See [architecture and operating instructions](docs/architecture.md), [multiplayer examples](docs/multiplayer.md), [verification](verification/README.md) and the [community migration inventory](docs/community-migration.md). Wack Devver serves #clankers and #p-wack-hacker. Wack Hacker owns the public feeds and scheduled posts.

| Process                         | Responsibilities                                                                                                                        |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [Gateway](gateway/index.ts)     | Conversation, work threads, [agent approvals](gateway/interactions.ts) and delivery for one Eve agent                                   |
| [Community](community/index.ts) | All seven slash commands, autocomplete, command buttons, #ship and #checkpoints threads and reactions, moderation, events and schedules |

Each process opens its own discord.js session. Only the gateway has an Eve binding. Each process has its own Redis lease. Neither calls the other.

## Run locally

Use Bun 1.5 and Node 24 for the Eve CLI.

```sh
bun install --frozen-lockfile
bun run check:oxray
bun run lint
bunx oxfmt --check .
bun run typecheck
bun test
bun run check:models
bun run check:invariants
bun run migrate
bun run build
docker build -f gateway/Dockerfile -t wack-gateway .
docker build -f community/Dockerfile -t wack-community .
```

Set `REDIS_TEST_URL` to a disposable Redis server on `127.0.0.1` to include gateway and lease tests. CI provides one. `bun run check:invariants` also runs these cases and can start its own local redis-server. `bun run dev` starts Eve. `bun run gateway` starts the gateway process with its internal liveness endpoint on port 8080. Both daemons wait for Discord credentials before logging in. `bun run community` starts the independent community client on port 8081.

## Run the bot

Use the configured bot token and application ID, Message Content intent, Redis, Turso and a shared agent ingress secret. See [.env.example](.env.example). The two daemons start with the same identity and acquire independent leases. The community daemon registers changed guild commands on login. Use `bun run community:register` for an offline preview.

Discord permissions apply across the guild when the channel lists are absent. For concurrent installations, scope the development bot with `DISCORD_CHANNEL_IDS` and `ORGANIZER_CHANNEL_IDS`. Keep the live forum, moderation, feeds and scheduled posts with one installation. The deployment variable names for production integrations are in the [feature comparison](docs/feature-parity.md).

## Conversations

Wack shows Discord's typing indicator while preparing a reply. The gateway logs reply time through Discord acknowledgement and whether a request went to Eve. These details stay out of messages.

A normal mention can stay inline. Work gets a public thread. Reply to a specific message to choose the topic. A correction applies at the next model step if one remains. Answer a paused question by replying directly to the question card. Use the exact action’s approval buttons for a write. A plain “yes” never authorizes an action. In a configured organizer workspace Wack can also read up to four verified Discord attachments per request, 1 MiB each and 2 MiB total.

Push to `codex/wack-eve-mcp-daemon` for the GitHub deployment of Wack Devver. Follow the [production handoff](docs/community-migration.md) before merging into main.
