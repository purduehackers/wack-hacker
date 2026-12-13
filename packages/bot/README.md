# `@repo/bot`

The Discord-facing process. A long-lived Bun program holding one `discord.js` gateway connection, an HTTP server for agent callbacks, and the single writer for the agent's visible replies.

It owns Discord I/O and nothing else. It has no model, no provider credentials beyond Discord, and no opinion about what the agent decides — it turns gateway events into queued turns, and stored desired state into Discord effects.

## Two surfaces

The process runs two things that share a Discord client and telemetry but not authorization or state:

| Surface          | What it is                                                                       | Where                                |
| ---------------- | -------------------------------------------------------------------------------- | ------------------------------------ |
| **Conversation** | Addressed messages become agent turns; the agent's replies get painted back      | `agent/`, `utils/conversation/`      |
| **Community**    | Slash commands, gateway automations, and local cron that never involve the agent | `commands/`, `events/`, `schedules/` |

## Layout

```
src/
  index.ts          composition root — the only place dependencies are wired
  instrument.ts     --preload: Sentry, before anything else loads
  env.ts            validated environment; declares only what the bot uses
  framework/        gateway, event router, dedup, HTTP server, scheduler, lifecycle
  agent/            the seam with packages/agents
    client.ts         typed HTTP transport, retry semantics
    render/           renderer + Discord REST writer (nonce-enforced)
    hitl/             human-in-the-loop components and interaction handling
    scheduled.ts      scheduled-occurrence admission
  utils/
    conversation/     the reconciler (see below)
    dates.ts          wall-clock helpers for one timezone
  commands/         /commit-overflow /ping /privacy /hack-night /image-drop /phack
  events/           agent chat, auto-thread, praise, ship + dashboard mirrors,
                    voice transcription, GitHub code previews, image drops, chat indexer
  schedules/        social announcements, website event sync, hack-night countdown, photography thread, cleanup
  integrations/     ships, dashboard, CMS, GitHub public code, image drops
scripts/
  register-commands.ts   explicit guild registration; never runs at startup
```

`framework/` is the reusable machinery — `defineEvent`, `defineCommand`, the router, dedup, the scheduler. Everything under `commands/`, `events/` and `schedules/` is userland written against it.

## The reconciler

`utils/conversation/` is the only thing that turns stored desired state into Discord effects and advances the queue. It is split by concern, with mutable lifecycle state held in `index.ts` and passed explicitly as `FlowRuntime` — which is what lets the other three files be independent:

| File        | Responsibility                                                            |
| ----------- | ------------------------------------------------------------------------- |
| `index.ts`  | `createConversationFlow` — started/stopped, pending sets, sweep scheduler |
| `queue.ts`  | inbound operations: submit, reset, HITL answer, schedule admit, parked    |
| `render.ts` | claim a dispatch, load its intent, paint it, record the applied revision  |
| `sweep.ts`  | the recovery loop over durable indexes                                    |
| `types.ts`  | shared shapes, no behavior                                                |

Sweep order is load-bearing: render first, so a durable terminal outcome exists before the queue transition tries to advance past a parked delivery.

## Rendering

`agent/render/` is the single writer for the agent's replies. Every write carries a nonce and checkpoints its projection, so a crash mid-paint resumes rather than duplicating. A terminal render outcome — `applied` or `discarded` — is the visible-commit barrier before the next queued turn may enter the agent.

The agent also calls Discord REST directly for its own domain tools. Those two clients keep independent rate-limit buckets on the same channel routes; both honour `retry_after`.

## Event handling

`framework/events.ts` attaches MessageCreate, MessageDelete, and both reaction events; `InteractionCreate` is attached separately for HITL and slash commands.

A message addresses the agent only when `<@bot>` starts the content, or it replies to a bot message inside a thread. Derived `mention` handlers run to completion before ordinary `message` handlers; siblings within a group run concurrently.

Before any filtering or side effect, each handler claims `dedup:<handler>:<eventKey>` in Redis with `NX PX 300000`. The handler name scopes the claim so sibling behaviors each see the same event. Five minutes covers gateway RESUME replay and brief deployment overlap. Redis failure fails closed and skips side effects.

## Timezone

The process runs **UTC**. Hack night is an Indiana event — a fact about the domain, not about whichever host runs the image — so the zone lives in `utils/dates.ts` as `TIME_ZONE` and is passed explicitly to `Intl` and to croner.

This matters most for `minuteId`, which is a cross-process coordination key: two bot instances claim a schedule fire by racing `SET NX` on the same key. If they disagreed about local time their keys would not collide, both claims would win, and the schedule would fire twice with no error anywhere.

## Running it

```bash
bun run dev      # watch mode, with the Sentry preload
bun run start    # production entrypoint
```

Guild commands register automatically after a merge to `main`. Manually:

```bash
CONFIRM_COMMAND_GUILD=772576325897945119 bun run register-commands
```

The script refuses to run unless that variable matches the guild id compiled into `@repo/shared/discord`, so a misconfigured environment cannot register somewhere else. The PUT replaces the whole command set, so repeating it is safe.

Organizers can run `/phack destination:https://example.com` to create a phack.rs link with a random eight-character slug. The optional `slug` argument sets a custom path, such as `hack-night`. Existing paths are preserved.

## Social announcements

YouTube, blog, and Instagram adapters share a post contract, persistent Redis queue,
and Discord embed builder. Polling runs every five minutes; delivery retries run
every minute. X and LinkedIn are deferred.

Social announcements run whenever the bot runs. Production baselines are already initialized.
Instagram needs `INSTAGRAM_USER_ID` and a long-lived `INSTAGRAM_ACCESS_TOKEN`;
YouTube and the blog need no credentials. Preserve the Redis state and refreshed
token across deployments. See [setup and recovery](../../docs/plans/socials.md).

## Container

Host-agnostic. Build from the **repository root** so the shared workspace is in context:

```bash
docker build -f packages/bot/Dockerfile -t wack-hacker-bot .
```

It listens on `PORT` (default 8080) for the agent's render, parked and scheduled callbacks, and for liveness probes.

The command uses the shortener API through the shared Eden client. Set `PHACK_TOKEN`; `PHACK_URL` defaults to `https://phack.rs`.
The Sandbox supervisor forwards both variables. Keep `VERCEL_API_TOKEN` for `/hack-night`, which updates a separate config store.
Before rollout, configure `PHACK_TOKEN` on the agent deployment and standalone bot hosts, then rebuild the bot image.

## Commit Overflow

Set `COMMIT_OVERFLOW_SECRET` to the same random signing key as the [website](https://github.com/purduehackers/commit-overflow-website). Leave it unset to disable forum sync, roles and pins. The supervisor forwards it to the bot at startup. The bot needs no ID or Turso credentials. After a merge, the existing guild registration job includes `/commit-overflow view [user]` for a public project link, update count and days toward the badge.

Only the winter forum in `packages/shared/src/discord/constants.ts` participates. A new project thread enrolls its owner and gets a pinned guide. The owner, an organizer or a Hack Bishop can mark the owner's updates with 🟩 or the server green square. The starter and other people's replies stay out of the feed. ✅ means the site accepted that message. 📌 pins a message in Discord. Wack Hacker respects the existing global publishing opt-out.

The bot signs each complete snapshot for `https://commit.purduehackers.com/api/discord`. Edits, removals, unmarks and deletions resync the thread. Every three hours the bot scans active and archived threads for missed updates and expiring attachment URLs. It avoids sending messages or changing roles in archived threads. The website owns season dates, active-day counts, claims and covers.

For rollout, migrate and configure the website first. Verify the bot can read thread history, send in threads, react, pin and grant the season role. Set the secret on the agent deployment last. Disable the bridge by removing that variable and restarting the supervised bot. The integration tests use local Discord doubles and a fake publisher.

### Test one project on a protected preview

The preview runner reads only the selected owner's project in the winter forum. It skips the pinned forum announcement and uses the normal opt-out, reaction and snapshot logic. It never connects to the Discord gateway, posts messages, changes roles, pins or reacts.

The protected Wack Hacker preview runs the reader as a standalone function. Each Vercel Queue delivery schedules the next check in 20 seconds. The message carries only a sequence number. Redis holds the active deployment ID, last digest and thread ID. The website gets an HMAC-signed snapshot when it changes or after three hours. ID Directory supplies names and handles.

Build with `bun packages/bot/scripts/build-commit-overflow-preview.ts <directory>` from the repository root. Use a fresh directory linked to `wack-hacker-v2` in the Purdue Hackers team. Deploy from that directory with `vercel deploy --prebuilt` to preview only. The bot project already has `DISCORD_BOT_TOKEN` and `REDIS_URL`. Supply four runtime variables to that deployment from a trusted shell using `-e NAME` for each.

- `COMMIT_OVERFLOW_PREVIEW_OWNER` selects the same Discord ID as the preview site.
- `COMMIT_OVERFLOW_PREVIEW_URL` is the website branch origin without a trailing slash.
- `COMMIT_OVERFLOW_PREVIEW_KEY` matches the website preview's separate signing key.
- `COMMIT_OVERFLOW_PREVIEW_ACCESS` is a dedicated website deployment protection automation secret.

Use authenticated `vercel curl` on that deployment. POST the hex HMAC-SHA256 of the worker deployment ID using the preview key to `/api/control?start`. GET `/api/control` twice to check the sequence advances. Starting a new deployment supersedes the old one. The runner stops December 21, 2026 at 6 am Indianapolis time. Revoke the rehearsal automation secret at cutover. The supervised gateway handles the live event after rollout.
