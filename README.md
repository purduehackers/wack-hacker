# Wack Hacker

Purdue Hackers uses one Discord identity per environment. Wack Devver is for development and Wack Hacker is for production. Two Bun daemons log in independently with that environment’s bot token.

See [architecture and operating instructions](docs/architecture.md), [multiplayer examples](docs/multiplayer.md), [verification](verification/README.md) and the [community migration inventory](docs/community-migration.md). Wack Devver rehearses community workflows in #p-wack-hacker. The main bot retains the public destinations.

| Process                         | Responsibilities                                                                                                                        |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [Gateway](gateway/index.ts)     | Conversation, work threads, [agent approvals](gateway/interactions.ts) and delivery for one Eve agent                                   |
| [Community](community/index.ts) | All seven slash commands, autocomplete, command buttons, #ship and #checkpoints threads and reactions, moderation, events and schedules |

Each process opens its own discord.js session. Only the gateway has an Eve binding. Each process has its own Redis lease. Neither calls the other.

## Run locally

Use Bun 1.5 and Node 24 for the Eve CLI. The offline checks use a scripted model, a disposable Eve project and no Discord credentials.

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
bun run check:discord
bun run build
docker build -f gateway/Dockerfile -t wack-gateway .
docker build -f community/Dockerfile -t wack-community .
```

Set `REDIS_TEST_URL` to a disposable Redis server on `127.0.0.1` to include the [multiplayer rehearsal](tests/rehearsal.test.ts), gateway and lease tests. CI provides one. `bun run check:invariants` also runs these cases and can start its own local redis-server. `bun run dev` starts Eve. `bun run gateway` starts the gateway process with its internal liveness endpoint on port 8080. Both daemons wait for Discord credentials before logging in. `bun run community` starts the independent community client on port 8081. Keep live credentials out of local rehearsals.

## Run the bot

Use the configured bot token and application ID, Message Content intent, Redis, Turso and a shared agent ingress secret. See [.env.example](.env.example). The two daemons start with the same identity and acquire independent leases. The community daemon registers changed guild commands on login. Use `bun run community:register` for an offline preview.

Discord permissions apply across the guild when the channel lists are absent. For concurrent installations, scope the development bot with `DISCORD_CHANNEL_IDS` and `ORGANIZER_CHANNEL_IDS`. Keep the live forum, moderation, feeds and scheduled posts with one installation. The deployment variable names for production integrations are in the [feature comparison](docs/feature-parity.md).

## Conversation controls

Channels default to all seven conversation features live within the configured scope. Set `WACK_CONVERSATION` to a JSON object keyed by parent channel ID. Use `"off"` or `"shadow"` for an entire channel, or override individual features. For example, this runs the first channel in shadow and disables grouping and active follow-ups in the second.

```json
{
  "100000000000000001": "shadow",
  "100000000000000002": { "grouping": "off", "followups": "off" }
}
```

The switches are `inline`, `threading`, `context`, `followups`, `milestones`, `social` and `grouping`. Each accepts `off`, `shadow` or `live`. Shadow logs a local classification without text. Other live features still run. Drain active work before switching off a whole channel.

Wack shows Discord's typing indicator while preparing a reply. The gateway logs reply time through Discord acknowledgement and whether a request went to Eve. These details stay out of messages.

With AI Gateway credentials, `bun run check:conversation` runs nine synthetic conversations against the live model. Add `--compare` to also run them without history. These checks incur model usage and never connect to Discord.

A normal mention can stay inline. Work gets a public thread. Reply to a specific message to choose the topic. A correction applies at the next model step if one remains. Answer a paused question by replying directly to the question card. Use the exact action’s approval buttons for a write. A plain “yes” never authorizes an action. In a configured organizer workspace Wack can also read up to four verified Discord attachments per request, 1 MiB each and 2 MiB total.

Push to `codex/wack-eve-mcp-daemon` for the GitHub deployment of Wack Devver. Follow the [production handoff](docs/community-migration.md) before merging into main.
