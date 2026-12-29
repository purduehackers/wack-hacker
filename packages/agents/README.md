# `@repo/agents`

The reasoning process. An [Eve](https://eve.dev) application that owns sessions, subagents, tools, skills, policy, approvals, and durable scheduling.

It never touches the Discord gateway and never renders the agent's replies — it publishes _desired state_ that `packages/bot` materializes. Its Discord domain tools do call Discord REST directly, but as an ordinary provider integration, on the same policy spine as GitHub or Linear.

## Layout

Eve discovers by filesystem convention, so directory position is semantic:

```
agent/
  agent.ts            model, compaction and session timeout
  instructions/       identity, voice, turn clock and provider discovery
  env.ts              validated environment
  instrumentation/    OpenTelemetry, Agent Runs and Sentry
  channels/           discord.ts — the single ingress/egress with the bot
  tools/              root tools and the direct provider catalog
  skills/             provider overviews and procedures for direct calls
  schedules/          dispatch.ts (durable occurrences), bot-supervisor.ts
  hooks/              cross-cutting session hooks
  subagents/<domain>/ one directory per provider domain
  lib/                everything the above is built from
scripts/              check-capabilities, check-serialization-boundaries, sandbox-admin
```

The policy runtime lives in `lib/policy/`. Discord state and rendering live in `lib/discord/`. The other libraries handle schedules, bot supervision, charts, attachments and shared validation.

Wack's [voice](agent/instructions/soul.md) lives alongside its [operating instructions](agent/instructions/identity.md). Use the [sample conversations](voice.md) to review a voice or model change.

## Subagents

Fourteen provider domains — **726 tools across 118 skills**.

| Domain  | Tools | Skills |     | Domain          | Tools | Skills |
| ------- | ----: | -----: | --- | --------------- | ----: | -----: |
| vercel  |   166 |     11 |     | outreach        |    23 |      5 |
| github  |   119 |     16 |     | figma           |    33 |      7 |
| discord |    68 |     14 |     | cloudflare      |    29 |      5 |
| sentry  |    68 |     15 |     | notion          |    24 |      4 |
| linear  |    64 |     16 |     | finance         |    16 |      6 |
| cms     |    54 |      6 |     | shopping        |     6 |      1 |
| buffer  |    50 |     10 |     | commit-overflow |     6 |      2 |

[Alexandria](agent/lib/alexandria/alexandria.md) adds a read-only root tool and nine on-demand skills outside the provider counts. The requester must hold the Organizers role in a live Purdue Hackers chat. Everyone who can read the destination can see the answer. Configure the Alexandria reader and set `ALEXANDRIA_WACK_TOKEN` on both services.

Buffer includes all 49 public API operations and one local history query. The root `render_chart` tool produces PNG/SVG/CSV from any authorized dataset or supplied table; `publish_artifact` provides stable public media URLs when requested. See [setup and rollout](../../docs/operations/buffer-and-charts.md).

Members can ask “Overflowify my PFP” or “Make a Commit Overflow avatar for @username with a Santa hat.” They can follow up with “add a Santa hat”, “nudge it right”, “turn it 15 degrees clockwise and make it 20% smaller” or “reset the hat position”. Edits build on the previous settings. “Reset the hat” restores all three. The sticker rotates and scales around its center, with size limited to 25–300% of the original and constrained by the PNG edges. Redis keeps these two layers for 24 hours after the last hat render, scoped to the requester, channel and pictured member. A fresh hat request replaces the edit. Older or expired pictures need a new render from a hat-free avatar. The root tool `commit_overflow_pfp` checks server membership and publishing preferences, then attaches a 512×512 PNG to the Discord reply. It uses the [generator’s](https://commit.purduehackers.com/pfp-generator) four-color Atkinson dither. The editor link lets members move, resize or rotate the hat. Delivery uses `DISCORD_BOT_TOKEN` and `ARTIFACT_READ_WRITE_TOKEN`, independently of project sync.

The `commit-overflow` specialist answers “how's my Commit Overflow going?”, “show @username's card” and “save my last update”. It reads projects and community progress from commit.purduehackers.com through the bot's signed endpoint, shows a member's project card as a Discord embed under the reply, and saves or unsaves posts by reacting 🟩 as Wack Hacker. The bot accepts that reaction only while a Redis save grant from the post's owner or an organizer exists, and its ✅ still marks a post as live. It needs `COMMIT_OVERFLOW_SECRET` and `DISCORD_BOT_TOKEN`. Tools queue embeds in Redis under the turn's dispatch, and the bot sets them on the final reply alongside any attachments. Removing other members' 🟩 needs Manage Messages in the forum.

Each domain's own `README.md` carries its skill tree and full tool table,
generated from its registry; `AGENTS.md` beside it holds what the next person
adding a tool there needs to know about the upstream API.

Each domain has the same shape:

```
subagents/<domain>/
  agent.ts              dynamic resolver — returns the subagent, or hides it
  instructions.md       the subagent's system prompt
  lib/registry.ts       every operation and skill, in one registry
  lib/tool_defs/        one file per tool, in skill-named bundles
  lib/skill_defs/       skill prose as markdown, imported as text
  lib/runtime.ts        the domain's policy runtime adapter
  skills/catalog.ts     skills: name, minRole, criteria, tool membership
  tools/catalog.ts      dynamic tool resolution against current auth
```

[The issue creation tool](agent/subagents/github/lib/tool_defs/issues/create_issue.ts) shows how to declare a strict input schema, risk level and executor. The catalog wraps each executor with the shared policy runtime and JSON validation.

## Direct provider access

The root agent can use the current caller’s provider tools directly. For example, it finds `commit-overflow__get_project` with `eve__search`, reads `commit-overflow__overview` with `eve__skill` and runs the operation with `eve__tool`. The root can also delegate work to a specialist. Delegated sessions do not inherit the root catalog.

Both routes use the same credentials, input schemas, role checks, approvals, budgets and audit policy. A missing credential leaves the tool discoverable and causes a configuration error when called. Approval records use the exact tool name from the original route. An approval for a specialist tool cannot authorize a direct call or vice versa. Never retry a denied or uncertain write through the other route.

`bun run check:capabilities` compares direct access against the specialist registries for each caller. Counts include one overview skill per visible provider and exclude unrelated root tools.

| Caller        | Tools | Skills |
| ------------- | ----: | -----: |
| Anonymous     |     0 |      0 |
| Public member |     6 |      3 |
| Organizer     |   666 |    121 |
| Admin         |   726 |    132 |

## The policy spine

`lib/policy/` is the single path from a model tool call to an executed effect:

```mermaid
flowchart LR
  M[model tool call] --> V["visibility<br/>role ≥ minRole?"]
  V --> A["approval<br/>risk → confirmation"]
  A --> B["budget"]
  B --> E["execute"]
  E --> R["redact<br/>provider secrets"]
  R --> AU["audit<br/>append-only, Turso"]
```

A missing principal hides provider capabilities. Public members can use six Commit Overflow tools across two skills. The runtime enforces both domain and tool permissions and rechecks Discord roles for approvals.

Discovery filters by role independently of skill loading. Provider configuration is deliberately _not_ a discovery condition — a missing credential is a typed execution-time failure, not a silently hidden capability.

## The JSON boundary

Eve serializes tool results and state across a JSON boundary, so anything that is not plain JSON — a `Date`, `Map`, `Set`, class instance, `Result`, or cycle — corrupts silently. `lib/serialization.ts` rejects those at runtime with a `InvariantViolated` naming the exact path and reason.

In CI, `scripts/check-serialization-boundaries.ts` checks that tool executors use `guardToolExecution` and state initializers use `assertStateValue`.

## Scheduling

Two different things share the name:

- **`schedules/dispatch.ts`** — the durable dispatcher. Scheduled tasks live in Turso; an occurrence becomes a queued turn through the bot's normal flow, with `message` actions posting directly and `agent` actions creating a placeholder-backed turn.
- **`schedules/bot-supervisor.ts`** — infrastructure, not a feature. Holds a Redis fence, starts a digest-pinned bot container, rotates it before Vercel Sandbox's 24-hour cap. Off by default (`BOT_SANDBOX_ENABLED=false`), which is what local development uses — the tick returns immediately and the bot runs on your machine.

### Bot sandbox administration

Run `bun run sandbox list` from `packages/agents` to inspect the bot's active generation.
Use `bun run sandbox cleanup` to preview orphan cleanup. Both commands need `REDIS_URL`,
`VERCEL_TOKEN`, `VERCEL_TEAM_ID`, and `VERCEL_PROJECT_ID`.

The package script runs the admin CLI under Node 24. Bun 1.5's built-in Undici lacks
`Dispatcher1Wrapper`, which the Vercel Sandbox SDK needs at import time.
See the [deployment guide](../../docs/operations/deployment.md) before applying a cleanup.

## Checks

```bash
bun run check:capabilities     # cross-file invariants over the capability surface
bun run check:serialization    # every Eve boundary is guarded
bun run buffer:schema          # every public Buffer operation and input field is covered
bun run build                  # eve build (requires Node 24+)
bun run info                   # eve discovery diagnostics
```

`check:capabilities` checks subagent files, tool inputs, skill membership and generated READMEs against each provider’s registry. It also compares the minimum role for each domain, skill and tool with [the migration baseline](capabilities/migration-baseline.json). A tool listed in two skills has a separate entry for each, so dropping either reference fails the check.

Additions are allowed. For an intentional removal or access change, run `bun run check:capabilities --json` to inspect the current inventory and update the affected entries in the baseline. Review public and admin access carefully, especially Commit Overflow and Buffer.

## Conventions

Schemas are canonical zod 4 — top-level string formats, `z.int()`, `z.strictObject()` on every model-facing input, `z.codec()` for genuinely bidirectional conversions, `z.stringFormat()` for named formats so a rejection reports _which_ format failed. The `rayhanadev/*` rules in `.oxlintrc.json` enforce this; a violation is a
lint error, not a review comment.

## Builds

Eve 1.30 discovers skills alongside their Markdown sources. Nitro loads Markdown and the Commit Overflow SVG as text through `nitro.config.ts`. The build uses Node 24. Follow the [deployment procedure](../../docs/operations/deployment.md#moving-to-eve-130) before replacing an older agent.
