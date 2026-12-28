# Discord and bot systems

## Discord ownership

`packages/bot` owns the single discord.js gateway client and is the only writer
of the agent's own replies. It is **not** the only Discord principal: the agent
deployment holds the same `DISCORD_BOT_TOKEN` as an optional provider credential
and calls Discord REST directly from its Discord domain tools, described under
[Discord operations](#discord-operations). Those tools are bounded by the shared
policy runtime rather than by a wire contract, and they never render agent
replies.

The bot process contains two distinct application surfaces:

1. **conversation surface** — addressed messages, placeholder/render/HITL/reset,
   covered in [Conversation engine](conversation-engine.md);
2. **community surface** — slash commands, gateway automations, and local cron.

They share the Discord client and telemetry, not authorization or state machines.

## Gateway configuration

`framework/gateway.ts` creates a client with intents:

- Guilds;
- GuildMessages;
- privileged MessageContent;
- GuildMessageReactions.

Partials are Message, Reaction, and Channel. There is no DM or GuildMembers
intent; handlers that need a member role refresh use targeted REST fetches.
Presence is online/watching. discord.js supplies the WebSocket identity, current
gateway state, and its rate-limit-aware REST manager.

The application is designed for the fixed Purdue Hackers guild
`772576325897945119`. Slash commands are registered only there. The generic
gateway router does not itself reject other guild IDs, so exclusive bot
installation is an operational privacy boundary for otherwise unscoped handlers.

## Event router

`attachEventRouter()` attaches MessageCreate, MessageDelete,
MessageReactionAdd, and MessageReactionRemove. `InteractionCreate` is attached
separately for HITL and slash commands.

### Addressing and ordering

A message addresses Eve only when:

- `<@bot>` or `<@!bot>` starts the content; or
- it replies to a bot message inside a thread.

Derived `mention` handlers run to completion before ordinary `message` handlers.
Ordinary handlers receive `isBotMention=true` and can skip agent-directed text.
Within either group, sibling handlers run concurrently with `Promise.all`.
Different gateway events are also concurrent because discord.js does not await
listeners.

Bot-authored messages and bot reactors are dropped. Deletes are not
sender-filtered. Partials are not force-fetched by the router; individual
handlers decide if they need current data. There are currently no
reaction-remove or message-update behaviors.

### Handler-level deduplication

Before filtering or side effects, each handler claims:

```text
dedup:<handlerName>:<eventKey> = 1, NX, PX 300000
```

The handler name scopes the claim so sibling behaviors each see the same event.
Five minutes covers gateway RESUME replay and brief deployment overlap. Redis
failure fails closed and skips side effects. Claims are not released when a
handler later fails, so the bias is at-most-once for five minutes rather than an
event retry queue.

Every executed handler is wrapped by `instrument()`. Expected typed errors are
counted/logged; invariant/untyped defects also reach Sentry. One sibling's
failure cannot cancel another.

## Discord operations

### Where they run

Every Discord operation the model can invoke is an ordinary domain tool in the
Discord subagent, executed against the agent deployment's own Discord REST
identity — the same shape as Linear, Notion, GitHub, or Vercel. There is no RPC
hop and no hand-written request/response contract.

```mermaid
sequenceDiagram
  participant M as Eve model
  participant T as Discord dynamic tool
  participant P as Shared policy runtime
  participant O as subagents/discord/lib/operations/*
  participant R as Discord REST

  M->>T: operation-specific input
  T->>P: approval / execute revalidation
  P->>O: tool execute(input)
  O->>R: Routes.* request with the agent's REST token
  R-->>O: Discord API value/error
  O-->>P: projected summary or typed failure
  P-->>M: plain JSON projection + audit
```

The bot keeps the Discord work only it can do: the gateway connection, community
handlers and slash commands, HITL interaction responses, and **rendering** —
`agent/render/discord-rest.ts` writing the agent's replies with nonce-enforced
idempotency. Those never crossed this seam and are unaffected.

The tradeoff taken deliberately: the renderer and the agent's message tools are
now two REST clients with independent rate-limit bucket state on the same
channel routes. Both honour `retry_after`; at this guild's volume the collision
risk is accepted in exchange for deleting the RPC layer.

### Operation modules

`subagents/discord/lib/operations/` holds the 68 operations, grouped by surface:
`members.ts`, `roles-channels.ts`, `assets.ts` (emoji/sticker/webhook),
`guild.ts` (guild/events/invites/audit/automod), and `messages.ts`
(messages/reactions/threads). Each entry is a `defineDomainTool` carrying its
`access` descriptor, so authorization, approval, budget, and audit are the
shared policy spine — identical to every other domain.

Missing configuration is declined by the runtime's `configurationError`: without
`DISCORD_BOT_TOKEN` the tools stay visible to role policy and fail closed at
execution, exactly like a missing `LINEAR_API_KEY`.

### Endpoint semantics that still matter

- Archived thread listing requires a channel. It follows public, private, and
  joined-private routes with each route's native cursor, deduplicates IDs, caps
  traversal, and rejects missing/nonadvancing cursors instead of returning a
  partial list.
- Sticker creation downloads bounded media, preserves the 512 KiB limit, and
  assigns correct PNG/APNG/GIF/Lottie filenames. Editing distinguishes omitted
  description from explicit `null`.
- Role-position tools summarize the role returned by Discord's position update,
  not a guessed local value.
- Real timestamp fields use ISO schemas. Provider-owned automod nested JSON
  remains explicitly pass-through where the public wire already requires it.
- Webhook results never project credentials/tokens.

### Model-controlled media fetch

Emoji, sticker, role-icon, webhook-avatar, and scheduled-event image operations
take an `httpUrl` the model supplies. `operations/common.ts::download()` rejects
embedded credentials and non-HTTP(S) schemes, follows redirects, times out after
15 seconds, checks the MIME type, and enforces both the declared `Content-Length`
and the actual byte length. It has **no host or private-IP allowlist**, and
without `Content-Length` the body is fully buffered by `arrayBuffer()` before the
actual-size rejection can fire.

These operations declare `risk: "write"`, whose default confirmation is `none`,
so there is no per-URL human gate: the only gate is the organizer-only Discord
subagent descriptor. Moving the operations out of the bot did not shrink this
surface — it moved the fetch into the agent process, which holds every provider
credential rather than only the Discord token. This is a described limitation,
not a claim that it is desirable.

## Slash command system

Commands are built at startup, but registration is never a boot side effect. It
is a standalone script, `packages/bot/scripts/register-commands.ts`, run by the
`register-commands` CI job after a merge to `main` and available to an operator
directly:

```bash
cd packages/bot
CONFIRM_COMMAND_GUILD=772576325897945119 bun run register-commands
```

Registration PUTs exactly `/ping`, `/privacy`, `/hack-night`, `/image-drop`, and `/phack`
to the fixed guild and refuses a mismatched confirmation guild, so the CI job cannot reach a
different guild even with a misconfigured secret. The PUT replaces the whole
command set, which is what makes repeating it on every merge safe.

### Common interaction dispatch

```text
Discord InteractionCreate
└─ dispatchInteraction()
   ├─ HITL handler first
   ├─ autocomplete → instrument(command.autocomplete) → respond(choices)
   ├─ ignore other non-chat-input
   ├─ SET bot:interaction:<id> NX EX 86400
   ├─ find command by registered name
   └─ trace + instrument(command.run)
      └─ reply/defer/edit/followUp
```

Autocomplete deliberately skips the interaction claim: Discord sends one per
keystroke, each already unique, so a claim would be a Redis write per character
to deduplicate nothing. It also has no failure notice — an autocomplete has no
channel to speak on, and leaving the typed text alone is the correct outcome for
an option that accepts free text anyway.

A Redis claim outage fails closed with an ephemeral temporary-unavailable
message. A duplicate is silently ignored because the winner should reply.
Unknown command skew is an invariant defect. All handler failures receive a
generic ephemeral error; typed details remain in telemetry.

### `/ping`

Public health check. It reports elapsed time since the interaction snowflake's
creation and rounded gateway ping. A malformed/nonpositive snowflake still
reports gateway ping.

### `/privacy`

Self-scoped, always ephemeral. One toggle — `view`, `opt-out`, `opt-in` —
stored as a Redis set of opted-out user ids (`@repo/shared/privacy`).

The user id always comes from the interaction, never from an option, so the
command cannot read or change anyone else's setting and needs no role gate.

Enforcement is local and lives at the three publish points, each checking
`isOptedOut` before it uploads: `emit-ship-message`, `emit-dashboard-message`,
and `image-drops`. Opting out is forward-looking — it stops future
uploads and does not delete what is already public.

### `/hack-night`

Current organizer/admin only, always ephemeral:

- `start` validates one Unicode emoji (including presentation selectors, skin
  tones, flags, and joined sequences) and a Hack Night version (`major.minor`),
  with an optional patch number, tag, and `v` prefix, such as `7.0`, `7.11`,
  `7.0-beta`, or `7.0.0-beta`,
  renames the fixed channel's whole leading emoji, then updates Dashboard Global
  Config's `version` key after removing the optional leading `v`, which the
  dashboard adds itself. The confirmation shows the normalized value;
- `reset` restores the moon prefix and does not change dashboard version.

Invalid emoji or version input gets a specific ephemeral correction before any
side effects. The dashboard's other config fields (`maintainer`, `title`, and
`description`) are not changed by this command.

Discord rename precedes Global Config update. A partial failure may leave the
channel renamed; rerunning is the convergence path.

`start` also takes an optional `event`, the slug of a CMS event, autocompleted
from the [event directory](#event-directory). Both lookups it
needs — the event, and the newest active `Hack Night Images` thread — run before
the rename, so an unknown slug or a missing thread rejects the whole command with
a specific ephemeral answer and no side effects. Linking then rewrites the
thread's drop record _additively_: the night keeps the batch it already had, so a
link made mid-night does not split the archive, and photos already filed under
that batch are attached to the event in one read-modify-write. A CMS that refuses
`events.images[]` is reported in the reply rather than failing the command.

### `/image-drop`

Organizer/admin only, ephemeral, one required `event` slug, autocompleted from
the [event directory](#event-directory). It reads the event
from the CMS first, then posts an announcement in the invoking channel, opens a
one-week `Image Drop — <event name>` thread on it, and records the drop as
`batchId = <event slug>`, `source = discord-drop`. If the record cannot be
stored, the thread and announcement are deleted — a drop thread with no record
ignores every upload, which is indistinguishable from a working one until someone
checks the CMS.

Opening a drop is gated; posting into one is not. A wrong slug, a channel that
cannot hold a thread, and a CMS that refuses to read events are all answered
ephemerally rather than raised, because the dispatcher renders a raised failure as
a generic "Something went wrong".

### `/phack`

Organizer/admin only, always ephemeral. Takes a full HTTPS `destination` and an
optional `slug`; omitting the slug generates a random eight-character path.
It creates `https://phack.rs/<slug>` through the shortener API with an organizer-owned API key. Creation never overwrites an existing slug;
generated collisions retry with a new slug, while custom slug collisions and
invalid inputs receive a specific reply. Slugs preserve case.

### Event directory

Both `event` options suggest from one cached list of CMS events, ranked against
what has been typed: prefix matches first, then word-boundary matches, then
substrings, each group most-recent-first. An empty query — the option focused
before anything is typed — answers with the most recent events. Choices read as
`<name> — <date>`, marked `(draft)` when the CMS says the event is unpublished,
and carry the slug as their value.

Three layers keep the CMS off a path Discord abandons after three seconds: an
in-process memo (60s) that absorbs a burst of keystrokes, `cms:events:v1` in
Redis (10 minutes) so a restart or a second instance starts warm, and the CMS
itself under a two-second budget with a 30-second cooldown after a failure. One
refresh serves a whole burst of keystrokes, and a keystroke waits at most 1.2s
on it before answering with what it already has — a cold cache answers the next
keystroke instead of missing the deadline on this one. A failed refresh serves
the last good list; a cold one serves nothing and the option still accepts free
text.

Suggestions are organizer-gated even though the commands are visible to
everyone: an unpublished event is a plan, and the CMS's event list is not
public. A non-organizer gets an empty list rather than an error.

Staleness is the trade for that budget. An event created a minute ago may not be
suggested yet, which is exactly why these are autocomplete options rather than
fixed choices — a hand-typed slug is still accepted, and both commands resolve it
against the CMS rather than against the cache.

## Community message and reaction handlers

### GitHub code previews

`github-code-preview` quietly replies to public GitHub `blob` links with `#L10`
or `#L10-L20` anchors. Each message gets at most three code previews with a linked
`path:line-range` title, a code block without added line numbers, and a GitHub
repository footer. Commit-SHA links show the repository-relative path; branch
and tag links retain the full ref/path because refs can contain slashes.
Previews are limited to 30 lines and 1,400 code characters
each, with a “Show more…” source link when truncated. Long links can further
reduce the snippet to stay within Discord's combined embed text limit. Bot
mentions, DMs, suppressed embeds, and links inside backticks or `<...>` are skipped.

After a preview reply is sent, the bot suppresses embeds on the original message
to remove Discord's social card. This requires Manage Messages in the channel
and affects all embeds on that message. Suppression is best-effort: Discord can
still surface a delayed unfurl after the update, and this handler does not watch
message updates to suppress it again. See
[Discord's race-condition discussion](https://github.com/discord/discord-api-docs/issues/7771).
Failed or empty previews leave the original embeds alone; suppression failures
are reported through the event logger and leave the code reply in place.
Permanent Discord 4xx failures, including missing permissions, are reported as
non-retryable upstream errors; timeouts, rate limits, and transport failures
remain transient.

Full commit-SHA links use one anonymous contents API request. Cached source
(32 files, at most 4 MiB) requires successful ETag revalidation on every use.
Branch and tag links fetch raw source alongside a fresh public-visibility check.
Requests omit credentials, reject redirects, and stop after five seconds or
1 MiB. Private, missing, rate-limited, binary, and out-of-range files produce no
preview. Failed requests other than 404 are reported through the event logger,
including GitHub's retry and rate-limit headers when present. Concurrent requests
for the same file share a download, and Redis deduplication runs alongside
fetching. Existing replies are not updated when messages or repository visibility
change.

### `praise`

A non-agent guild message containing flexible/case-insensitive
`wackity hackity praise me` grants the WACKY role and reacts 🥳;
`wackity hackity go away` removes it and reacts 🤐. WACKY is celebratory state,
not an authorization tier.

### Agent-reply feedback

A reaction on a seven-day `turn-message` index entry emits an `ai.feedback`
telemetry event joined to the Eve session/turn. 👍, ❤️, 🔥, 💯, and ✅ are
positive; 👎 and ❌ are negative; every other named emoji is recorded as unknown.
The per-handler dedup key includes message, reactor, and emoji. Feedback neither
resumes Eve nor changes conversation state.

### `auto-thread`

For fixed #ship and #checkpoints, a post shows work when direct/forwarded text
contains a URL or direct/forwarded attachments exist.
In #ship, direct and forwarded text must also provide at least six explanation
words after URLs are removed. Word segmentation supports languages written
without spaces. Attachment-only posts and shorter explanations receive separate
DM instructions when deleted.

- Compliant posts get a `<displayName> - <first 54 chars>` thread with a three-day
  archive and up to three reactions based on the caption and images. Each
  reaction comes from a different category. WACKY members also get a celebration
  reply. See [checkpoint and ship emoji selection](post-emojis.md).
- For noncompliant posts, the bot saves a copy, deletes the post and tries to
  DM the author the copy and reposting instructions.

Sibling community handlers are concurrent. The dashboard skips ships that fail
the explanation rule, but deletion is not an ordered gate for other invalid
posts.

### Anti-spam

When a member repeats a post in four distinct channels within two minutes,
Wack Hacker alerts organizers in #community. Other content from the member
in that window suppresses detection. The bot ignores stale events and duplicate
message IDs. It updates one alert without pinging the member.

Automatic deletion applies only to identical, nonempty, unedited text in the
Purdue Hackers server. Replies, forwards, polls, stickers, embeds, attachments
and ambiguous matches go to organizers for review. Before deleting, the bot
reads each remaining copy from Discord and verifies its message ID, channel,
author and exact text. An edit or a failed read stops the batch. A missing
message does not count toward the four channels. Earlier removals by the bot
still count while they are in the window.

The bot handles one batch per author at a time. It attempts one DM after its
first successful removal, even if other deletions failed. The alert counts
failed moderation requests and links to remaining posts in up to 15 channels.
The next copy triggers another check of failed deletions. There is no scheduled
retry. Discord does not offer a conditional delete, so an edit can still arrive
between the final read and the delete request.

Each gateway tracks its own window. During a deployment, Redis deduplication
can divide a run between gateways. Other handlers run concurrently, so
deletion cannot prevent or retract an earlier dashboard post.

### Ship mirror

`emit-ship-message` folds direct/forwarded text, projects image/video media, and
POSTs a stable message-ID record to `ships.purduehackers.com`. MessageDelete
removes it; 404 is a normal no-op. There is no edit synchronization.

Eligibility also requires the ship explanation rule above. A URL in folded text
or at least one _direct_ attachment is still required. A forwarded attachment
satisfies auto-thread's work-evidence check, but a #ship post still needs six
explanation words. A forwarded attachment alone is insufficient for the mirror.

### Dashboard mirror

For non-agent public messages, `emit-dashboard-message`:

1. requires a guild and rejects private threads;
2. resolves parent/category;
3. excludes four fixed internal categories;
4. requires @everyone ViewChannel;
5. renders Discord markdown to HTML with REST-backed mention resolution;
6. POSTs raw markdown, HTML, author/channel/time, and attachment URLs to the
   Purdue Hackers dashboard API.

Uncertain category/permission fails closed. Mention resolution failures degrade
the rendered mention rather than aborting the whole mirror. There are no edit or
delete mirror handlers.

### Image drop upload/removal

A thread is a drop when `image-drop:<threadId>` holds a record. The weekly photo
thread is the one exception: any public or private thread whose parent is fixed
#hack-night and whose name begins `Hack Night Images` also resolves, falling back
to a date-derived batch when the record is gone. No other thread is ever filed on
a guess.

A direct image attachment in a drop thread is deduplicated by
`(source, batch, message, filename)` through Payload, then downloaded and
uploaded sequentially. When the drop names a CMS event, each upload is also
appended to that event's `images[]`. The handler reacts ✅ if every image was
filed or ❌ if any failed.

`events.images[]` is a whole-array write, so appends are serialized per event
in-process and verified after the write; a lost update raises `Transient` and is
retried.

A failing status on that write is not believed until the event is read back.
Payload runs `afterChange` hooks _after_ the document commits, so a hook that
throws — the events collection's reminder-email blast, when the CMS's mail key is
rejected — answers with that hook's status for a change that is already saved.
Read as a refusal, it once told an organizer their photos had not been attached
while they sat on the event. Both `attachImages` and `detachImages` therefore
re-read and treat a saved-but-errored write as the success it was.

A genuinely failed attach leaves the photo archived under its batch: the reaction
stays ✅, the failure is reported to telemetry, and the thread gets one Redis-
claimed notice quoting what the CMS said and pointing an editor at the batch.

On ❌ reaction, the original author or a freshly resolved organizer/admin may
bulk-delete Payload media for that Discord message; the removed ids are then
detached from the linked event. The bot clears its own ✅ reaction after removal.
Per-attachment CMS failures are represented principally by the visible ❌; the
outer handler currently returns an instrumented success.

### Voice transcription

A Discord voice message with a `.ogg` attachment reacts 🎙️, downloads audio,
and uses Groq `whisper-large-v3-turbo` in English. Small files try whole-audio first;
size-class failures or files over 24 MiB use Ogg Opus chunks near 20 MiB.

`splitOggOpus()` preserves headers, sequence numbers, EOS bits and CRC. At most
10 chunks transcribe concurrently with one local retry. Partial output keeps
order with failure markers; long replies split under 1,900 characters. The first
message is a reply and subsequent pieces are ordinary channel messages.

## Bot-local schedules

These are Croner jobs inside the bot and are different from user-created durable
agent schedules. Every nominal Indiana-time occurrence claims:

```text
bot:schedule:<name>:<YYYYMMDDHHmm> = 1, NX, EX 14 days
```

`protect:true` blocks one process from overlapping itself. Claims survive body
failure, the scheduler supplies no catch-up/retry queue, and the next cron time
is a different key. Social announcements maintain their own persistent queue.

### Every five minutes — social announcements

`socials-poll-{youtube,blog,instagram}` discover new
public posts using a shared adapter contract. YouTube and blog feeds share
`rss-parser`; Instagram uses the Instagram Login media API. Each source has its
own baseline, pending posts, and known IDs in Redis without a
TTL. Production baselines are already initialized and must be preserved across deployments.

`socials-deliver-*` runs every minute, sends a consistent embed to #📡socials, and
publishes it to following channels. The configured channel must be an announcement
channel. Fenced source leases serialize polling and delivery across bot instances.
Sends persist intent first and use a stable enforced nonce; a post remains pending
until both sending and publishing succeed. Retries reconcile against bot-authored
channel history and publish an existing unpublished message without resending it.
Instagram token maintenance runs daily at 09:15 and saves refreshed credentials
in Redis.

X and LinkedIn are deferred. See [socials setup and recovery](../plans/socials.md)
for account IDs, credentials, baseline commands, feed-window limits, and repair.

### Daily 09:00 — website event sync

`website-event-sync` queries upcoming CMS events in start-time order. It first
publishes the next event within seven days whose name starts with `Hack Night`
and a version number (including patch versions). Matching is case-insensitive and
requires the space in `Hack Night`. An already-published next Hack Night blocks later drafts;
Hack Lite needs manual publication. It then uses published events to create missing external
Discord events with their title, times, location, plain-text description, and
website link. The bot needs the guild's Create Events permission.

The link carries the CMS event id in its fragment, so later runs recognize an
event even if its website slug or title changes. Existing website links and
matching titles/start times also prevent duplicates of manually created events.
This job creates missing events only; edits, cancellations, and removals stay
with organizers. Each CMS event gets at most one create attempt per run. A
failed create does not stop the remaining events; failures are reported together
after the batch. The next day's fresh Discord list detects a write whose
response was lost.

The CMS requires an explicit end time. The sync never infers one: legacy records
with a missing, invalid, or non-increasing end time are skipped. Missing locations
point users to the website. Drafts, past events, and records without a usable
title, category, slug, or start are skipped. Descriptions are shortened to Discord's limit while
preserving the website link. There is no startup catch-up; this becomes active
when the bot version containing the schedule is deployed.

### Friday 20:00 — photography thread

Posts and pins a random hack-night greeting, removes one recent pin system
notice, starts `Hack Night Images - MM/DD`, pings the hack-night role in the
thread, then stores `image-drop:<threadId>` as an unlinked hack-night drop
batched `hack-night-YYYY-MM-DD` for thirty days. Completed Discord effects are not rolled back if a later step fails.

### Friday 23:58 — Lightning Time countdown

Posts a two-minute warning and edits it through 16 charge boundaries plus
midnight using DST-safe absolute Indiana instants. Three `/users/@me` probes
estimate median REST latency so edits are sent slightly early. Individual frame
edit failures warn and continue; initial setup failure ends the job.

### Sunday 18:00 — cleanup

Chooses the first thread-bearing message from the latest ten hack-night channel
messages, resolves the stored drop or Friday fallback, lists CMS images, posts a
total/top-five contributor summary when nonempty, then archives and locks the
thread. A CMS/send failure before the final step prevents archive on that run.

## Community integrations

| Service                 | Data/behavior                                                                             | Failure/timeout notes                                                |
| ----------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Privacy DB              | Self preference CRUD                                                                      | Typed retries for rate/5xx/transport; no explicit fetch timeout      |
| Dashboard Global Config | Hack-night version                                                                        | Parsed at startup; typed retry; no explicit fetch timeout            |
| Dashboard message API   | Public message identity/content/HTML/attachments                                          | All non-2xx currently treated transient; no explicit timeout         |
| Ships                   | User/message/title/content/media metadata                                                 | Upstream message ID idempotence; rate/5xx retry; no explicit timeout |
| Payload CMS             | Drop media binary + source/batch/message/user metadata, and the linked event's `images[]` | 15s requests; 2,000-document listing cap; uploads not shared-retried |
| Groq                    | Raw Discord voice audio/transcript                                                        | Whole-file size fallback; chunk retry once                           |

## Current behavior and limitations

These details matter when diagnosing effects:

- The gateway router has no fixed-guild guard; exclusive installation is assumed.
- Event and bot-local schedule dedup claims occur before filters/work and are not
  released on failure.
- Community sibling handlers are concurrent. A deleted noncompliant ship post
  can race with dashboard publication.
- Dashboard and ships do not synchronize edits; dashboard does not synchronize
  deletion.
- `/privacy` is forward-looking only: opting out stops future uploads and
  does not retract anything already published.
- A prior reaction by the same user/message can suppress photo ❌ removal for
  five minutes because that handler's dedup key omits emoji.
- Payload attachment errors are collapsed into an outer success plus ❌ signal.
- Photography/cleanup select records by broad recent-name/thread heuristics.
- Missing post-midnight drop record can split Saturday uploads from Friday's
  archive batch.
- Event attach serialization is in-process only, so two overlapping deployments
  can still contend for `events.images[]`; the write is verified and retried
  rather than locked across processes.
- Several provider/CDN requests have no common deadline; CMS is the consistent
  timeout exception. Voice attachment download buffers the whole Discord CDN
  response before applying the 24 MiB whole-vs-chunk decision.
- A second process signal can cut short the first graceful drain because the
  shutdown operation is idempotent and the wrapper then exits.

These are descriptions of the current implementation, not promises that the
limitations are desirable.

## Parity

- the operation modules preserve nested malformed-data handling, stickers, role
  positions, legacy routes and archive pagination;
- the Discord operation modules project every response explicitly, so provider
  output contracts are visible in the source rather than inferred;
- `bun run check:capabilities` in `packages/agents` proves the exact 68-key registry.
