# Wack Hacker

A small Discord pilot for Purdue Hackers. One Bun gateway owns the Discord connection. It handles quick replies and sends substantive work to a single Eve agent. Both use [the same voice](agent/instructions/soul.md).

[Read the combined plan, examples, and release gates](docs/plans/mcp-first.md). **This branch replaces the old application. Keep it off the production bot.** Community jobs, writes, approval cards, and full multiplayer controls have separate migration gates.

## Run locally

Use Bun 1.5 and Node 24 for the Eve CLI. The offline checks use a scripted model, a disposable Eve project and no Discord credentials.

```sh
bun install --frozen-lockfile
bun run lint
bunx oxfmt --check .
bun run typecheck
bun test
bun run check:discord
bun run build
docker build -f gateway/Dockerfile -t wack-gateway .
```

Set `REDIS_TEST_URL` to a disposable Redis server on `127.0.0.1` to include the gateway and lease tests. CI provides one. `bun run dev` starts Eve. `bun run gateway` starts the gateway process with its internal liveness endpoint on port 8080. The gateway defaults to disabled.

## Configure an isolated pilot

1. Use [.env.example](.env.example) locally. Keep credentials outside the repo. Set a shared random `AGENT_INGRESS_SECRET` of at least 32 characters, a dedicated Redis URL and Gateway access. For local testing point `AGENT_URL` at the loopback URL printed by Eve. Vercel supplies that variable through the service binding.
2. Use a separate Discord application and approved test channel in the PH guild. Configure the bot ID and token, Message Content intent, and permissions for reading history, messages, public threads, reactions and files. List parent channels explicitly in `DISCORD_CHANNEL_IDS`. Leave `ORGANIZER_CHANNEL_IDS` empty for chat only. Privileged channels must be in both lists and suitable for the results.
3. For the event comparison, set a dedicated Discord MCP bot token with minimal visibility and a CMS MCP key with read-only Events access. Missing URL or token pairs disable the corresponding service. The two credentials are separate from the gateway token.
4. Optionally apply [the workspace migration](migrations/0002_workspace_receipts.sql) once to a new libSQL database and provide its Turso URL and token. Skip this for chat and event reads. Never reapply it to an existing migrated database.
5. Enable `WACK_GATEWAY_ENABLED=1` only on the isolated gateway. Mention the test bot with “Are the next Hack Night times the same on the website and Discord?” In the work thread, mention the bot with `status` or `stop`. The pilot binds controls to the requester.

The [root configuration](vercel.ts) uses a Vercel Daemon for Discord and a bound Eve service. Production currently uses a different repository root and gateway. An ordinary Vercel preview skips Daemons. Follow the [rollout plan](docs/plans/mcp-first.md#release-and-rollback) before changing the live project.
