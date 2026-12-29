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

Set `REDIS_TEST_URL` to a disposable Redis server on `127.0.0.1` to include the [multiplayer rehearsal](tests/rehearsal.test.ts), gateway and lease tests. CI provides one. `bun run check:invariants` also runs these cases and can start its own local redis-server. `bun run dev` starts Eve. `bun run gateway` starts the gateway process with its internal liveness endpoint on port 8080. The gateway defaults to disabled. `bun run community` starts the independent community client on port 8081. Keep live credentials out of local rehearsals.

## Configure an isolated pilot

1. Use [.env.example](.env.example) locally. Keep credentials outside the repo. Set a shared random `AGENT_INGRESS_SECRET` of at least 32 characters, a dedicated Redis URL and Gateway access. For local testing point `AGENT_URL` at the loopback URL printed by Eve. Vercel supplies that variable through the service binding.
2. Use the existing Wack Devver application and approved test channels in the PH guild. Configure the bot ID and token, Message Content intent, and permissions for reading history, messages, public threads, reactions and files. List parent channels explicitly in `DISCORD_CHANNEL_IDS`. Leave `ORGANIZER_CHANNEL_IDS` empty for a public-only pilot. Privileged channels must be in both lists and suitable for the results.
3. For the event comparison, set a dedicated random bearer for the [calendar MCP](agent/channels/mcp.ts) and a CMS MCP key with read-only Events access. Public event lookups can use the published website and Discord’s public scheduled events when a dedicated connection is unavailable. The two credentials are separate from the gateway token.
4. For durable memory, routine receipts or workspaces, follow the [pilot database instructions](docs/architecture.md#release-and-recovery). Chat and MCP reads work without Turso.
5. Enable `WACK_GATEWAY_ENABLED=1` only on the isolated gateway. Ask the bot “Are the next Hack Night times the same on the website and Discord?” in an organizer test channel. In the thread, participants can ask for `status`. Only the requester can say `stop` or narrow a running task with “Actually, only use last year.”

6. Run `bun --no-env-file community/register-commands.ts` to validate the seven guild commands. With the pilot environment loaded, run `bun community/register-commands.ts --apply` to register or update them on Wack Devver. Check the [rehearsal instructions](docs/community-migration.md) before testing provider-backed commands.

See the [implementation audit](docs/implementation-audit.md) for pilot settings, verification coverage and remaining work.

## Conversation controls

The gateway stays silent outside the allowlist. Once enabled, allowlisted channels default to all seven features live. Set `WACK_CONVERSATION` to a JSON object keyed by parent channel ID. Use `"off"` or `"shadow"` for an entire channel, or override individual features. For example, this runs the first channel in shadow and disables grouping and active follow-ups in the second.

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

Push to `codex/wack-eve-mcp-daemon` on GitHub to release Wack Devver. The `wack-eve-pilot` project tracks that branch as its production environment. Verify the Git SHA in Vercel and check both daemon leases after each release. The [root configuration](vercel.ts) deploys both daemons and the Eve service together. An ordinary Vercel preview skips Daemons.

Wack Hacker still runs from `main` with a different repository root and gateway. Follow the [rollout plan](docs/plans/mcp-first.md#release-and-rollback) before changing the live project.
