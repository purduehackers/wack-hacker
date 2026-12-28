# `@repo/bot`

The Discord-facing process. A long-lived Bun program holding one `discord.js` gateway connection, an HTTP server for agent callbacks, and the single writer for the agent's visible replies.

It owns Discord I/O and nothing else. It has no model, no provider credentials beyond Discord, and no opinion about what the agent decides — it turns gateway events into queued turns, and stored desired state into Discord effects.

## Two surfaces

The process runs two things that share a Discord client and telemetry but not authorization or state:

| Surface          | What it is                                                                       | Where                                |
| ---------------- | -------------------------------------------------------------------------------- | ------------------------------------ |
| **Conversation** | Addressed messages become agent turns; the agent's replies get painted back      | `agent/`, `utils/conversation/`      |
| **Community**    | Slash commands, gateway automations, and local cron that never involve the agent | `commands/`, `events/`, `schedules/` |

## Project reactions

For each new post in #ship and #checkpoints, Wack Hacker adds three distinct reactions. Project matches come first. Celebratory emojis fill remaining slots if the caption or media yields fewer than three matches or the scoring service fails.

Install FFmpeg on your PATH for local video processing and tests. The bot image includes it. Direct and forwarded Discord videos contribute frames at 0, 2 and 4 seconds when available. The bot processes up to two clips of 32 MiB each within the shared eight-second download and decoding budget. Still images and frames share a ten-image limit.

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
  schedules/        social announcements, website event sync, Commit Overflow reminders, hack-night countdown, photography thread, cleanup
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

## Badge submissions

The optional [badge command](../../docs/plans/badge-discord.md) accepts SVG artwork in badge threads. The workshop owns confirmation, stock and publication.

## Commit Overflow

Set `COMMIT_OVERFLOW_SECRET` to the same random signing key as the [website](https://github.com/purduehackers/commit-overflow-website). Leave it unset to disable forum sync, roles and pins. The supervisor forwards it to the bot at startup. The bot needs no ID or Turso credentials. At launch, enable the GitHub repository variable `REGISTER_COMMIT_OVERFLOW=true` for the regular guild registration job to include `/commit-overflow view [user]` and `/commit-overflow notifications [enable]`. View shows a member their Commit Overflow profile as a public embed in the channel, the same card the agent shows. Only admins can pass `user` to look up someone else. Against a site deploy without the `profile` read, it falls back to a link, update count and days toward the badge. Notifications default on. `/commit-overflow notifications enable:false` stops the daily ping; `enable:true` turns it back on.

Only the winter forum in `packages/shared/src/discord/constants.ts` participates. A new project thread enrolls its owner and gets a pinned guide. The owner, an organizer or a Hack Bishop can mark the owner's updates with 🟩 or the server green square. The starter and other people's replies stay out of the feed. ✅ means the site accepted that message. 📌 pins a message in Discord. Wack Hacker respects the existing global publishing opt-out.

Normal signed snapshots include a top-level `mentions` object rebuilt from published posts. Its `users` and `channels` maps hold names keyed by Discord ID. Its `roles` map holds `{ name, color? }` with custom colors in `#rrggbb` format. Post content retains raw Discord syntax. Only cached same-guild channels visible to @everyone are included, excluding threads. Renderers should fall back for missing IDs. All three maps are sent empty if the serialized snapshot exceeds 2 MB before signing.

The bot signs each complete snapshot for `https://commit.purduehackers.com/api/discord`. Edits, removals, unmarks and deletions resync the thread. Every three hours the bot scans active and archived threads for missed updates and expiring attachment URLs. It avoids sending messages or changing roles in archived threads. At 6 pm Indianapolis time, 12 hours before the 6 am day reset, the bot pings each builder in their project thread if they have not marked an update that day. The ping names however much time is left. If the bot starts after that window, or on opening day, it catches up once for anyone still uncommitted. After two completed days without a commit, the ping also mentions `/commit-overflow notifications enable:false` as a Discord command mention. The website owns season dates, active-day counts, claims and covers.

For rollout, migrate and configure the website first. Verify the bot can read thread history, send in threads, react, pin and grant the season role. Set the secret on the agent deployment last. Disable the bridge by removing that variable and restarting the supervised bot. The integration tests use local Discord doubles and a fake publisher.

### Test one project on a protected preview

Wack Hacker uses its existing Discord connection for rehearsals. Leave the production signing key unset. Set the sensitive `COMMIT_OVERFLOW_PREVIEW` variable on the supervisor to a JSON object with these fields.

- `owner` and `thread` are the exact Discord IDs of the tester and their project thread.
- `origin` is the registered website preview branch URL without a trailing slash.
- `secret` matches the preview website's isolated signing key.
- `access` is a dedicated website deployment protection automation secret.

After startup or a gateway reconnect, the bot reads the selected thread once. A 🟩 or server green square addition or removal triggers an immediate sync. Message edits, replies and deletions use the same handler. Only that thread and owner can reach the protected site. The preview has no timer, role grants, pins, command registration, acknowledgments or welcome posts.

Test with a reply from the thread owner. Add 🟩, verify the update on the preview and remove 🟩 to check it disappears. At cutover, remove the preview variable, revoke its automation secret and follow the rollout instructions above. The preview stops accepting events at 6 am Indianapolis time on December 21, 2026. Setting a live signing key selects live mode immediately.
