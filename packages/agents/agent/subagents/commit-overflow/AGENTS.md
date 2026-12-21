# `commit-overflow` — notes for adding a tool here

Written for whoever extends this domain, not for the agent that runs it. Runtime
guidance belongs in `instructions.md` and `lib/skill_defs/*.md`; this is what the
upstreams do and where they will surprise you.

## Upstreams

Three of them:

- **commit.purduehackers.com** — `POST /api/discord`, signed with
  `COMMIT_OVERFLOW_SECRET` (HMAC-SHA256 over `"<ms timestamp>.<body>"`, headers
  `x-commit-time` and `x-commit-signature`). It is the bot's snapshot ingest, and
  also answers `{action:"profile", owner}` and `{action:"community"}`. The
  site's `src/lib/agent.ts` owns those shapes; `lib/site.ts` parses them. A site
  deploy without an action rejects it as a malformed snapshot with 400.
- **Discord REST**, as the bot user (`DISCORD_BOT_TOKEN`). Reactions only. Nothing
  here posts messages: the project card is an embed queued with
  `agent/lib/discord/embeds.ts`, which the bot sets on the final reply.
- **Redis** — the save grants in `@repo/shared/commit-overflow`, and queued embeds.

## The save contract with the bot

The bot (`packages/bot/src/integrations/commit-overflow.ts`) publishes a post
when its author or an organizer reacts 🟩. It ignores bot reactions, except its
own 🟩 on a message with a save grant whose `owner` is the author, whose
`thread` is the message's channel, and whose `by` is the owner or a current
organizer. So:

- `save_post` writes the grant **before** reacting, and revokes it if the
  reaction fails.
- `unsave_post` revokes the grant **before** removing reactions, so a failed
  removal can't leave a live, authorized marker.
- Grants live 400 days. The bot re-collects whole threads, so an expired grant
  would silently unpublish a post on the next sync.

The agent and the bot share one Discord identity. Never react 🟩 anywhere else
with this token. The grant check is the only thing that keeps a bot reaction
from publishing a post.

## Discord limits

- Archived or locked threads cannot take reaction changes.
- Removing another member's reaction needs Manage Messages in the forum.
  `removeUserMarker` reports a 403 as `false` instead of throwing.
- Message lists come 100 at a time. `ownerPosts` reads only the newest page.

## Adding a tool

New tools go in `lib/tool_defs/<bundle>/<tool>.ts`, one per file, where
`<bundle>` is the name of the skill that lists it (or `base`). Register it in
`lib/registry.ts` under `COMMIT_OVERFLOW_TOOLS` and add its name to the skill's
`tools` array. `check:capabilities` fails if a tool is unreachable from every
skill and the base set, or if a skill names a tool that does not exist. Then run
`bun run --filter @repo/agents readmes`; the README's tables are generated and
CI fails when they are stale.
