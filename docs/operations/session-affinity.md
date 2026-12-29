# Keeping conversations on their original deployment

With only `AGENT_URL`, the bot can send unbound work directly to one agent.
Drain that pair before replacing it. For open conversations on Eve 0.31.3,
the bridge keeps each session, approval and child stream on its own runtime.

## Single-project releases

Production runs on `wack-hacker-v2` from `main`. For a new agent build,
verify its immutable origin and identity with the authenticated
`/discord/execution` probe. Add it to `AGENT_EXECUTION_TARGETS`, set
`current` and `legacy` to that same deployment ID, then redeploy the
supervisor. Verify the active gateway's `agent.routing.configured` event
and check the release smoke test. Keep earlier targets in the same project
while conversations or dispatches still reference them.

## Historical bridge for Eve 0.31.3

1. Keep the original Workflow project on Eve 0.31.3. Apply
   [the legacy bridge](legacy-session-affinity-0.31.patch) in a clean checkout
   of `c07edcd123b1057cf4a0d84056183be94446eb74`. Run `git apply --check`
   first. Keep its dependencies and Workflow state. Old sessions start
   children on the latest deployment in that project.
2. Build Eve 1.30.0 in a separate project. Both projects need the same
   conversation Redis, application database, artifact access and directional
   ingress secrets. Use distinct secrets for the two directions. Verify that
   both agents can reach the same active gateway.
3. Pause gateway admissions and let in-flight requests settle. Stop the old
   bot supervisor before starting the new one. While the old project still
   dispatches schedules and cleans artifacts, set
   `AGENT_MAINTENANCE_ENABLED=false` on the new project. Enable Buffer
   snapshots in only one project.
4. Keep `AGENT_URL` set. Set `AGENT_EXECUTION_TARGETS` on the new agent and
   bot. The supervisor passes it to the gateway. Vercel supplies
   `VERCEL_DEPLOYMENT_ID` and `VERCEL_PROJECT_ID`. Only local tests may
   substitute `AGENT_EXECUTION_ID` for the deployment ID and use loopback
   origins.

Replace these sample entries with immutable deployment URLs, IDs and sandbox
providers from the serving deployments. Begin with `current` equal to
`legacy` to test the bridge. The example shows the registry after promotion.

For an immutable URL behind Vercel Authentication, include the target project's
[automation secret](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation)
as `protectionBypass` on that target beside `origin`. Keep the entire registry
in a secret environment variable. The gateway sends this credential only to
the selected deployment. The separate Wack bearer is still required. Omit the
field on loopback. Don't copy an authenticated registry into logs or tickets.

Verify both projects from the running gateway before admitting users. A
successful request from an authenticated developer session alone can mask a
missing gateway credential. To rotate a credential, update that entry, replace
the gateway, check the deployment identity and revoke the prior secret. The
binding keeps its original owner across rotation.

```json
{
  "legacy": "dpl_old",
  "current": "dpl_new",
  "targets": [
    {
      "identity": {
        "id": "dpl_old",
        "projectId": "prj_legacy",
        "runtime": "eve-0.31.3",
        "sandbox": "vercel-sandbox-v1"
      },
      "origin": "https://wack-legacy-123456abc-purdue-hackers.vercel.app",
      "enabled": true,
      "capabilities": ["session-affinity-v1"]
    },
    {
      "identity": {
        "id": "dpl_new",
        "projectId": "prj_current",
        "runtime": "eve-1.30.0",
        "sandbox": "durable-bash-v2"
      },
      "origin": "https://wack-next-987654abc-purdue-hackers.vercel.app",
      "enabled": true,
      "capabilities": ["session-affinity-v1"]
    }
  ]
}
```

Apply [the workspace migration](durable-bash.md) before starting the new agent.
[Stop](../system/task-cancellation.md) is automatic on verified Eve 1.30.0 turns.
For a single project with no old sessions, both selectors can point at the same
immutable target. A direct URL alone cannot establish which deployment owns a turn.

## Promote and verify

- After a build, run `bun run check:agent-routing` from `packages/bot` with
  `REDIS_TEST_URL` pointing to a disposable Redis on 127.0.0.1. Set `LEGACY_AGENT_OUTPUT` to the retained build's
  `.output` directory and add `--with-legacy` to rehearse promotion, restart
  and rollback. The test uses synthetic identifiers and local Workflow state.
- On a test deployment, resume a legacy session, its child stream and a
  pending approval. Check a queued turn that has no session yet. Existing
  sessions, deliveries and queued work retain legacy ownership. Failed or
  conflicting probes and unreadable records must block execution.
- Change only `current` for new traffic. Replace the gateway with one carrying
  the updated registry. Verify a fresh conversation, a restart, a delayed
  attachment after reset and rejection of an old approval. Reset rotates the
  generation on the same owner. Confirm a hosted sandbox reattaches before
  admitting more users.

## Roll back and retire

Return `current` to the previous deployment and roll the gateway configuration.
Keep all bound targets enabled. Never repoint a deployment ID at a different
origin. An unavailable owner blocks work until restored. Investigate receipts
before retrying any write with an unknown outcome.

Redis keeps `agent:execution:<continuationKey>` without expiry. The dispatch
record `agent:dispatch-execution:<dispatchId>` retains the original target for
late attachment downloads. Do not delete either key to move a conversation.
A quiet queue alone cannot establish that a target is unused. Account for
all bindings, parked approvals, callbacks and unexpired artifacts before
retirement. While `legacy` still names the old project, even new conversations
need it for discovery. Switch that selector only after reconciling all
pre-bridge work. Transfer maintenance jobs once the old jobs have stopped.
