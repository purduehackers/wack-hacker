# Production deployment

## Why there is a supervisor

The bot is one always-on container because it owns the Discord gateway. Vercel
Sandbox has a 24-hour maximum lifetime, so the agent deployment runs a
five-minute Eve schedule — `packages/agents/agent/schedules/bot-supervisor.ts` —
that replaces an expiring sandbox. It holds a Redis fencing lock, starts a
digest-pinned candidate, waits for its structured `/health` readiness response,
atomically publishes the new generation, drains the old command, and removes
safe orphans.

It lives in the agent because Eve already owns a durable cron surface and
because the agent is already the _reader_ of the generation record
(`agent/lib/bot/endpoint.ts`). One deployment owns both sides of that record.
The cost of that choice is deliberate coupling: promoting a bot image is an
agent deployment, and rolling back the agent rolls back the configured bot
image with it.

This supervision exists **only** to bridge Vercel Sandbox's 24-hour turnover.
`BOT_SANDBOX_ENABLED=false` makes the tick return immediately, which is what a
developer running the bot on their own machine wants: set `BOT_URL` to that
machine and no image is needed. The supervisor is not removed by that flag, only
idled, so nothing about the deployment changes when it is flipped back.

Sandbox instances are deliberately **nonpersistent** and replace-on-crash. Redis,
not a sandbox filesystem, owns queues, render intent/projection, receipts, and
the active fencing generation, so a replacement recovers without a disk image.
This supersedes the earlier `getOrCreate`/snapshot plan: snapshotting could retain
injected credentials, stale binaries, caches, and local drift. A crashed or
unhealthy instance is therefore drained/deleted when possible and recreated
from the reviewed immutable image.

## Required GitHub configuration

Configure these before using the release workflows:

- Variables: `VCR_IMAGE` (repository only, for example
  `vcr.vercel.com/team/project/wack-hacker-bot`), `VCR_PROJECT`, `VERCEL_SCOPE`,
  and `AGENT_VERCEL_PROJECT`.
- Secrets: `VERCEL_TOKEN`, `REDIS_URL`, `TURSO_API_TOKEN`, `TURSO_DATABASE_URL`, and
  `TURSO_AUTH_TOKEN`.
- A protected GitHub environment named `production` with required reviewers.
- Vercel project roots and root-level frozen-lockfile install commands as
  described in the repository README. Neither package can be uploaded alone
  because both use the `@repo/shared` workspace.

`BOT_IMAGE` belongs to the agent project and must be a full
`vcr.vercel.com/...@sha256:<64 lowercase hex>` reference. VCR images are
project-scoped: build/login with `VCR_PROJECT` set to the project whose
credentials start the sandbox and use that project's repository path, or Sandbox
creation fails with image-not-found.

## Production layout

`wack-hacker-v2` serves `eve.purduehackers.com` from `main`. This project
owns the agent, schedules, registry image and Discord gateway supervisor.
The project name predates Eve 1.30. Keep `AGENT_VERCEL_PROJECT`, `VCR_PROJECT`
and the project segment of `VCR_IMAGE` together.

For ordinary releases, keep both routing selectors on one verified deployment
in this project. The [routing runbook](session-affinity.md) explains how to
retain earlier deployments for active turns and file downloads. Changing the
production alias alone does not update an immutable conversation route.

### Historical migration to Eve 1.30

Ship the database changes first. The Vercel build can start while the
database workflow is still waiting for approval. Keep the application on its
current release until `0002_workspace_receipts.sql` has run and both tables
pass [database verification](database.md). The previous release can read
the expanded database. Preserve the additional tables during rollback.

The [Eve upgrade guide](https://eve.dev/docs/guides/upgrade#existing-sessions)
describes the runtime boundary for existing sessions. Choose a rollout before
upgrading the gateway and agent.

- **Keep open conversations.** Follow the [session affinity runbook](session-affinity.md).
  It includes the bridge patch for Eve 0.31.3, two-project setup, promotion
  checks and rollback. Keep a single gateway and supervisor.
- **Start fresh.** Pause new admissions and schedule dispatches on the old
  pair. Finish queued work, approvals, callbacks and attachments. Resolve or
  explicitly end existing sessions. Stop the old supervisor and start the
  matched new pair. Repeat the drain before rolling back. Preserve receipts
  and reconcile uncertain writes on their original deployment.

Validate the rollout in an isolated preview. Check a child stream, approval,
attachment, restart and duplicate delivery. Gateway readiness alone cannot
verify hosted sandbox reattachment.

## Release checks

Build the gateway and agent from the same checkout. Apply migration 0002
before directing traffic to the new agent. For a runtime upgrade, keep the
[retained project](session-affinity.md) serving its existing sessions or
complete the drain procedure first. Verify the target registry, deployment
IDs and artifact credentials together.

Use a disposable Redis server on loopback with an empty database. The
compiled turn check simulates model responses and Discord callbacks while
running Eve, Workflow, the bot client and the render store.

```sh
export REDIS_TEST_URL=redis://127.0.0.1:6379
export SKIP_ENV_VALIDATION=1
bun install --frozen-lockfile
bun run lint
bunx oxfmt --check .
bun test
bun run build --force
(cd packages/agents && bun run check:sandbox-bundle)
bun packages/agents/scripts/check-discord-turn.ts
bun packages/bot/scripts/check-agent-routing.ts
```

CI also builds the retained agent from the pinned source and bridge patch.
The gateway test uses two compiled servers, restores the same Redis ownership
after restart, rolls back and checks that stale controls stay blocked.

To exercise the Vercel function itself, keep the same local test environment
and run these commands in `packages/agents`. The handler checks use a local
Workflow endpoint. They do not contact a hosted project.

```sh
VERCEL=1 VERCEL_ENV=preview NITRO_PRESET=vercel bun run build
bun run check:sandbox-bundle "$(command -v node)" .vercel/output/functions/__server.func
bun scripts/check-vercel-output.ts
```

The [image test](../../packages/bot/scripts/check-image.sh) accepts a built
Linux amd64 bot image and a Redis image. It creates an internal Docker
network and starts a disposable Redis instance. Discord.js logs into a local
WebSocket gateway with test credentials. The test checks readiness before
and after login, callback authentication, one reply to a replayed `/ping`,
native PNG handling and clean shutdown.

## Release

The gateway image and Discord command set follow the production branch of
`AGENT_VERCEL_PROJECT`. Both workflows verify the GitHub repository and branch
through Vercel before writing. If the branch differs, validation still runs
and the current gateway and commands stay in place. A failed lookup stops
the release.

Merging bot, shared or build changes to `main` runs **Release bot** (`image.yml`):

1. Builds `linux/amd64` from `packages/bot/Dockerfile` and pushes an immutable
   digest to VCR, then waits until VCR serves that exact digest.
2. Exports an SPDX SBOM with a checksum-pinned Syft and extracts the BuildKit
   SLSA provenance.
3. Scans the immutable digest and fails on any fixable HIGH or CRITICAL.
4. Attests provenance and the SBOM to GitHub's attestation store, keyless via
   this workflow's OIDC identity, then verifies what it published.
5. Pins `BOT_IMAGE` to the digest and **rebuilds the deployment already
   serving** — not a fresh deploy from the checkout, which would ship the agent
   as a side effect of releasing the bot.
6. Waits up to fifteen minutes for `bot-supervisor` to adopt the digest and for
   the bot to report a ready `/health`. A green Vercel deployment is not a
   release until this passes.

Then verify one non-destructive Discord command and check Sentry for
`bot.sandbox.ensure`, gateway reconnects, schedule failures, and render backlog.

Local preflight, after `vercel vcr login docker`, uses the same registry check:

```bash
bun packages/shared/scripts/release-check.ts image \
  vcr.vercel.com/<team>/<project>/wack-hacker-bot@sha256:<digest>
```

## Failure and rollback

Promotion is replace-before-drain: an unhealthy candidate never becomes active.
If smoke fails after commit, **do not rebuild a tag**. Dispatch **Release bot**
with the last known-good digest in its `image` input: it skips the build,
re-verifies that digest's attestations and scan, and re-pins it. This creates a new fenced
generation from the old immutable image and is the bot rollback. Then repeat the
Discord check.

Because supervision now ships with the agent, `vercel rollback <deployment-url>`
on the agent also reverts the `BOT_IMAGE` that deployment carried — but it does
**not** by itself replace the running sandbox, which only the next scheduled
reconcile does. Prefer dispatching **Release bot** with a digest for a bot rollback, and
reserve `vercel rollback` for agent code faults.

If a reconcile fails, preserve its logs and the read-only snapshot before
repairing anything:

```bash
bun packages/shared/scripts/ops-inspect.ts redis
(cd packages/agents && bun run sandbox list)
```

- A digest that VCR cannot inspect was never ready for promotion.
- A candidate health failure leaves the previous generation active and attempts
  candidate cleanup.
- A cleanup warning is not permission to delete the active sandbox. Let the
  next ensure pass reconcile it, then use the guarded cleanup below if needed.

## Manual sandbox cleanup

The schedule normally sweeps only its own tagged, fenced orphans. The admin
script is dry-run by default and uses the same tags. Run it from
`packages/agents` so Bun loads that package's ignored `.env.local`; it needs
`REDIS_URL` plus `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, and
`VERCEL_PROJECT_ID`. It preserves the Redis active name and refuses generations
newer than the active fence:

```bash
cd packages/agents
bun run sandbox list
bun run sandbox cleanup
bun run sandbox cleanup --apply
```

Run `--apply` only after confirming no deploy or reconcile is in flight. For a DB
maintenance quiesce, first redeploy the agent with `BOT_SANDBOX_ENABLED=false` —
the schedule then returns immediately while the rest of the agent keeps serving —
wait for any in-flight reconcile to finish, capture the active name with `list`,
and explicitly stop it:

```bash
bun run sandbox stop-active --confirm <exact-active-sandbox-name> --apply
```

The active Redis record intentionally remains as evidence. Once supervision is
re-enabled, the next reconcile sees the missing sandbox and safely advances to a
new generation. Never delete the fence counter or active-generation key to force
recovery.
