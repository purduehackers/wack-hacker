# Wack Hacker

AI agent for [Purdue Hackers](https://purduehackers.com), living in Discord. Mention it in a thread and it can read and act across the services the club runs on — GitHub, Linear, Notion, Vercel, Sentry, Figma, the CMS, the bank — without anyone leaving the channel.

- **Welcome a new member.** The [welcome DM](docs/operations/welcome.md) helps members sign up for event emails, meet people in #introductions and find projects or Hack Night details. Organizers can review the funnel in Turso.
- **Ask about a project.** Wack has 726 provider tools grouped into 118 skills. A member can check Commit Overflow progress and save updates. Organizers and admins have additional access.
- **Look up a past decision.** Organizers can ask [Alexandria](packages/agents/agent/lib/alexandria/alexandria.md) about the club's history and get links to the original Discord messages. Everyone in the destination channel can read the answer.
- **Keep a conversation going.** The bot stores queued messages, approvals and delivery receipts in Redis. Read the [Eve upgrade procedure](docs/operations/deployment.md#moving-to-eve-130) before changing runtimes.
- **Follow a task.** [Work cards](docs/system/work-cards.md) show progress, private details and long results. [Stop](docs/system/task-cancellation.md) is available for verified turns on pinned deployments.
- **Submit a badge.** The [badge command](docs/plans/badge-discord.md) opens a draft in the workshop and tracks its status in the original thread when the workshop is configured.
- **Schedule a task.** Ask for a reminder, recurring post or one-off task at a specific time.
- **Moderate repeated posts.** Wack [rechecks matching text across four channels](packages/bot/src/events/anti-spam.ts) before deleting messages. Organizers review ambiguous matches.

## How it is put together

Two long-lived processes and a shared library. The package boundary is an ownership boundary, not just source layout.

```mermaid
flowchart LR
  D[Discord]

  subgraph bot["packages/bot — Bun + discord.js"]
    GW["gateway client"]
    FL["ConversationFlow<br/>the only reconciler"]
    RN["renderer<br/>single writer for replies"]
  end

  subgraph agents["packages/agents — Eve"]
    CH["Discord channel"]
    SE["session + policy"]
    TO["14 domain subagents"]
  end

  ST["ConversationStore"]
  R[("Redis")]
  T[("Turso")]
  API["provider APIs"]

  D <-->|gateway + REST| GW
  GW --> FL --> RN --> GW
  FL <--> ST
  CH <--> ST
  ST <--> R
  FL -->|turn · answer · reset| CH
  CH -->|wakeup| FL
  CH --> SE --> TO --> API
  SE --> T
```

| Package                              | What it owns                                                                                  | Docs                                |
| ------------------------------------ | --------------------------------------------------------------------------------------------- | ----------------------------------- |
| [`packages/bot`](packages/bot)       | The Discord gateway, slash commands, community automations, and rendering the agent's replies | [README](packages/bot/README.md)    |
| [`packages/agents`](packages/agents) | Sessions, reasoning, subagents, tools, policy, approvals, durable schedules                   | [README](packages/agents/README.md) |
| `packages/shared`                    | Cross-process schemas, the Redis conversation aggregate, the Drizzle schema, typed errors     | —                                   |

Redis is the coordination truth between the two processes; HTTP between them is transport and wakeup only. Neither package takes a value import from the other, so `discord.js` never enters the agent's runtime and the AI SDK never enters the bot's.

For the full picture — state machines, trust boundaries, execution traces, and current limitations — start with [System internals](docs/system/README.md).

## Running it locally

Use [Bun](https://bun.sh) 1.5.0 and Node 24 for the Eve build and Vercel sandbox admin CLI. See `.bun-version` and `.node-version`.

```bash
bun install
```

Fill in the per-package `.env.local` files — `.env.example` documents every variable and which phase it belongs to. Then run the two processes in separate terminals:

```bash
cd packages/agents && bun run dev
cd packages/bot     && bun run dev
```

Guild commands register automatically after a merge to `main`. To register from a workstation:

```bash
cd packages/bot && CONFIRM_COMMAND_GUILD=772576325897945119 bun run register-commands
```

## Deploying to Vercel

One Vercel project, rooted at `packages/agents`. The bot is **not** a Vercel project — it is a container the agent starts and supervises.

`eve deploy` cannot resolve the `@repo/shared` workspace dependency, so the project must build from the repository root.

### 1. Create the project

```bash
bunx vercel link            # from the repository root
```

In project settings:

| Setting                                  | Value                                                  |
| ---------------------------------------- | ------------------------------------------------------ |
| Root Directory                           | `packages/agents`                                      |
| Include files outside the root directory | **enabled** — required for `@repo/shared`              |
| Install Command                          | `bun install --frozen-lockfile` (run at the repo root) |
| Build Command                            | `bun run build`                                        |

### 2. Set environment variables

`.env.example` documents every variable and which capability it unlocks. The minimum for a running agent:

```bash
bunx vercel env add AGENT_INGRESS_SECRET --environment production   # bot → agent bearer
bunx vercel env add BOT_INGRESS_SECRET --environment production     # agent → bot bearer
bunx vercel env add REDIS_URL --environment production
bunx vercel env add TURSO_DATABASE_URL --environment production
bunx vercel env add TURSO_AUTH_TOKEN --environment production
bunx vercel env add DISCORD_BOT_TOKEN --environment production
```

Provider credentials are optional. A domain whose credential is absent stays visible to role policy and fails closed at execution — it is not silently hidden.

### 3. Apply the database schema

```bash
cd packages/shared && bun run db:migrate
```

### 4. Deploy the agent

```bash
bunx vercel deploy --prod
```

### 5. Point it at a bot

The agent needs somewhere to send turns. On Vercel that is a **Sandbox**: no
separate host, but Sandbox caps an instance at 24 hours, so the agent runs a
five-minute `bot-supervisor` schedule that starts a replacement and retires the
old one behind a Redis fence.

```bash
bunx vercel vcr login docker
docker buildx build --platform linux/amd64 -f packages/bot/Dockerfile \
  --output "type=image,name=vcr.vercel.com/<team>/<project>/wack-hacker:$(git rev-parse HEAD),push=true" .

bunx vercel env add BOT_SANDBOX_ENABLED --environment production   # true
bunx vercel env add BOT_IMAGE --environment production             # vcr.vercel.com/...@sha256:<digest>
```

Take the digest from the `exporting manifest list` line, not `exporting
manifest` — the list is what carries the platform index the supervisor resolves
through. `bun packages/shared/scripts/release-check.ts image <ref>` confirms the
registry serves that exact digest and that it contains `linux/amd64`.

`BOT_IMAGE` must be a full `@sha256:` digest, never a tag. VCR images are
project-scoped, so build and log in with the _same_ project whose credentials
start the sandbox, or Sandbox creation fails with image-not-found.

Running the bot locally instead — the normal loop while developing — needs
neither variable: set `BOT_SANDBOX_ENABLED=false`, leave `BOT_IMAGE` empty, and
point `BOT_URL` at your machine. `BOT_SANDBOX_ENABLED=true` with an empty
`BOT_IMAGE` fails the reconcile rather than starting a broken bot.

### Releasing after the first deploy

Do not repeat the manual steps above for production changes. Merging to `main` runs **Release bot** (`image.yml`): it builds `linux/amd64`, scans, attests provenance and an SBOM, pins `BOT_IMAGE` to the digest, rebuilds the serving deployment, and waits for the supervisor to adopt the digest and report healthy. To roll back, dispatch the same workflow with a known-good digest in `image` — it skips the build and re-pins that one.

That flow, its required GitHub variables and secrets, the smoke check, and rollback are documented in the [operations runbooks](docs/operations/README.md). A successful Vercel deployment is not a successful bot release until the smoke check passes.

## Contributing

Read [AGENTS.md](AGENTS.md) for the project conventions. CI enforces every Oxray rule, rejects inline suppressions and treats warnings as failures.

## Redis migration

The bot and the Vercel agent use one native Redis connection per process. Set
`REDIS_URL` to `rediss://wack:<password>@redis.server.purduehackers.com:6379` in
both runtimes. Node Redis is shared because the Vercel agent runs on Node.js and
the bot runs on Bun. Local development can use `redis://localhost:6379`.

Before switching production:

1. Set the GitHub `production` environment secret `REDIS_URL` for the bot release
   workflow. The agent passes its own `REDIS_URL` into newly started bot containers.
2. Build the new bot image and coordinate its promotion with the agent deployment.
   An old bot image still expects the Upstash REST variables.
3. Pause bot traffic, agent schedules, and supervision, then copy existing Redis
   data with key names, types, values, and remaining TTLs intact. Keep privacy
   opt-outs, social-post baselines and queues, refreshed Instagram credentials,
   image-drop records, and conversation state. This is not a disposable cache.
4. Switch both runtimes to the same destination and resume with the new image.
   Verify delivery and supervision before disconnecting the old integration.

The connection fails commands after five seconds instead of replaying queued
writes after a network failure. A later operation can reconnect. Existing Lua
transitions still run atomically. The apps do not use the root Redis account.

Run `REDIS_TEST_URL=redis://127.0.0.1:6379 bun test` against disposable Redis.
Use the [release checks](docs/operations/deployment.md#release-checks) for compiled agent and image tests. Existing
`check:invariants`, `check:delivery`, and `check:render` scripts also accept
`REDIS_URL`; they exercise synthetic conversations through the real Lua scripts.
