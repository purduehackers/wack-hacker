# Wack in a multiplayer Discord server

The [Bun gateway](../apps/agent/gateway/index.ts) owns conversational Discord delivery. A second [discord.js daemon](../apps/bot/index.ts) handles community events and commands under the same Discord application. Eve runs substantial work in the same Vercel project. The [deployment binding](../packages/agents/vercel.ts) sends gateway requests to its own release. The web service and gateway share configuration. Keep the pilot bot, Redis namespace and Turso database separate from the main bot. After login the gateway reads an impossible channel address through its deployment binding. The “Eve binding verified” log confirms the shared secret and private route without opening a session. The public alias does not expose `/discord`.

## A turn in the room

1. Intake checks the guild, parent channel and trigger. It waits 150 ms for a directly addressed greeting or complete question and 620 ms for fragments, up to two seconds or 12 messages. Controls bypass the wait. Until admission, an interrupted burst may be lost.
2. Redis admits source IDs once under a 30-second writer lease. The gateway refetches messages and checks membership. It can include a participant's suggestion without giving them the requester's authority.
3. The [context builder](../apps/agent/gateway/context.ts) follows the reply chain, active branch and speaker. It uses up to 12 relevant messages, or 20 for group discussion, from at most 50 preceding messages. The evidence budget is 6,000 UTF-8 bytes. The router and Eve use [the same projection](../apps/agent/lib/context.ts) for the speaker, origin, capabilities, attributed quotes, verified knowledge, current objective, ordered requester corrections, confirmed progress and artifacts. Eve keeps the latest user message and attachments in their native turn. The [multiplayer examples](multiplayer.md) show delayed recall without a database.
4. A local rule or one tool-free model call decides whether to answer, ask, react, stay quiet or hand off work. Intent and tone describe this turn only. The router sees the speaker, local time, current room, available grants, current work and attributed evidence. A normal answer has a typing indicator and one final reply. Timing and routing stay in logs.
5. Work uses a public thread under the same parent. Eve keys a session by parent, thread, requester and access level. It adds the current origin and quotes, rechecks scoped memory and archive references and applies owner corrections on the next model step. The gateway delivers conversational replies and approval cards.

## Authority and evidence

[Verdex](https://github.com/rayhanadev/verdex) evaluates the [requester’s role, resource, effect and ownership](../apps/agent/lib/policy.ts) inside Wack. The Discord gateway verifies membership. Each provider checks its own credentials and validates the target.

| Requester | Resources                                                                                     | Changes                                                                 |
| --------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Member    | Public information, community features, personal workspace, disposable execution              | Propose knowledge and create artifacts                                  |
| Organizer | Member resources, team history, organizational memory, connected apps and the shared computer | Review knowledge and approve their own ordinary changes                 |
| Admin     | Organizer resources and access management                                                     | DNS changes need requester approval. Role grants require another admin. |

An organizer can ask for team evidence in public. Everyone reading that conversation can see the reply. A participant can supply context without inheriting ownership of another person’s task. Live role checks run again for sensitive tools, approvals and delivery. Scheduled work has its own grants and no inherited human role.

Discord channel settings control participation, automatic capture and scheduled work. A legacy sandbox audience tag identifies the existing disk. It does not limit the channels where the team can resume it. Alexandria research follows archive leads in one MCP call. Wack verifies original messages and image revisions before presenting evidence.

[Eve connections](../apps/agent/agent/connections) load provider schemas. [Discord MCP](https://discord.purduehackers.com/mcp) uses the bot token for this environment. Wack checks guild and channel ownership. Announcements, topics and role changes use the gateway’s durable effect path. Both Discord daemons keep their own discord.js event handlers. The [feature map](feature-parity.md) identifies local exceptions and credential requirements.

The following example uses a **fictional** parent ID. Supply the JSON as `WACK_CHANNEL_POLICY` only after checking the audience.

```json
{
  "100000000000000001": {
    "environment": "organizer",
    "initiative": "off",
    "memory": "review",
    "capabilities": [
      "public.read",
      "public.create",
      "organization.read",
      "history.search",
      "memory.propose",
      "memory.review",
      "workspace.virtual"
    ],
    "cooldownSeconds": 0,
    "dailyBudget": 0
  }
}
```

- **History.** Set `ALEXANDRIA_MCP_TOKEN` for the [Eve connection](../apps/agent/agent/connections/alexandria.ts). Use `alexandria_research` for an investigation and `alexandria` for targeted lookup. Archive-wide SQL stays outside shared chat. The [adapter](../apps/agent/agent/lib/alexandria.ts) starts with ranked search across the archive. For a targeted search, include search text with the channel filter. Wack opens bare message IDs in Alexandria to find the original channel. Context reads prioritize the seed, direct replies and adjacent messages on both sides. Alexandria and Discord MCP lookups share the same original-message checks. Wack verifies caller and bot access to each source and reads message bodies and embed text directly from Discord. Wack labels attachment OCR separately, checks the source revision and attachment position, and includes source links. A prior reply can quote earlier evidence, so the service and writer recheck session references. Missing or changed evidence can require a new thread.
- **Memory.** Ephemeral rooms skip automatic capture. Recall follows the requester. In opted-in rooms, a direct message to Wack can propose a decision, commitment, successful fix or explicitly requested observation even when Wack replies inline or reacts. The router classifies the original message by meaning in the same model call. Eve can propose observations from substantive turns. Both paths keep the speaker’s evidence and require review. Grouped fragments cannot support one durable claim. New verified observations follow the requester’s role across conversations. Project and thread IDs retain provenance. Older project records keep their original scope. Each disclosure requires live access to the original evidence. Personal preferences stay with their owner. Neither prior messages nor tool output grant permissions.
- **Consolidation.** The [Eve schedule](../apps/agent/agent/schedules/dream.ts) checks hourly at minute ten. It expires stale records and considers a bounded batch at 4:10 am Indianapolis time or when the queue reaches 50. The planner compares dated evidence and confirmed operation outcomes across projects in one audience. It can link recurring responsibilities and fixes, flag changed decisions, or propose a synthesis for review. Acceptance of a request does not establish delivery. A transaction checks evidence and revisions. Repeated claims supply no independent authority. Ordinary recall accepts only current verified records with live sources. The writer rechecks before disclosure.
- **Approvals.** Organizers can review proposals with accessible evidence. The card identifies the scope and binds the requester, session, turn, interaction, call, destination, content, revision and expiry. Eve resumes that turn after a valid click. Membership changes require a second admin. The gateway [reconciles](../apps/agent/gateway/effects.ts) lost acknowledgements before reporting a result.
- **Questions.** The gateway binds a direct Discord reply to the requester, original thread, exact prompt and current Eve turn. A question expires after ten minutes. Answering a question cannot approve a write.
- **Files.** [Staging](../apps/agent/lib/artifacts.ts) binds charts and workspace files to the originating audience, requester and turn. Use `publish_artifact` with a SHA-256 and a path under `/workspace/` or `/wack/projects/<project>/`. A native file keeps its organizer audience through final delivery. Up to nine attachments may total 8 MB. Files larger than 1 MiB use private Vercel Blob. The gateway verifies the bytes and rechecks access before attaching them to the final response. SQL receipts expire after one hour and Blob objects after a day.

## Optional execution

Chat, MCP reads and memory require no Linux VM. The virtual workspace persists per-session files and operation receipts in Turso. Members have a personal workspace and disposable execution. Team files require an organizer. Native execution requires Turso and the explicit `workspace.native` capability. Eve loads the Sandbox SDK only when executing. The `run` task gets a fresh offline VM and a 20-second command limit.

For a shared organizer computer, set `WACK_ORGANIZER_SANDBOX_NAME`. Retain `WACK_ORGANIZER_SANDBOX_CHANNEL_ID` only to identify an existing disk tagged with that value. The [adapter](../apps/agent/agent/lib/sandbox/native-provider.ts) checks the sandbox identity, audience, persistence, network and mounts on resume. Shared reads require organization.read. Shared writes require organization.draft. The `work` task creates or resumes a named project under `/wack/projects`. Run Bash commands, install dependencies from the [allowed package hosts](../apps/agent/agent/lib/sandbox/native-provider.ts), write scripts and build for up to four minutes per command. Each stop snapshots files and dependencies. Processes end at stop. Import text or binary files from the requesting session by path and SHA-256. Keep credentials outside the VM and run untrusted code in the disposable environment. A [generation record](../migrations/0007_native_lifecycle.sql) pins the audience and sandbox identity. A missing snapshot requires operator intervention. An uncertain write blocks replay until reconciliation. Use [retireComputer and reconcileNative](../apps/agent/agent/lib/sandbox/native-store.ts) with the pinned identity and evidence for the specific operation.

## Scheduled participation

A default deployment has no routines. Use text channels within the configured scope. Organizer routines also require a verified private parent. A channel policy must opt in with a positive daily budget, cooldown and public read and create capabilities. Set `WACK_ROUTINES` to a map such as `{"100000000000000002":{"revision":1,"routines":["unanswered-help"],"optOuts":[]}}`. Change the revision when changing a plan. Scheduled work uses its own principal, occurrence ID and approved policy. Revoking the channel or plan stops a pending submission.

| Routine             | Eligible room                | Final check                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| unanswered-help     | Help, project or organizer   | Wait 90 seconds. Suggest can offer specific help based on the conversation. Assist can stay quiet, reply, prepare a draft, check the calendar or look up public documentation. Only a generic query goes to web search. The answer uses both the conversation and the sources. Organizer discussions stay out of web search. The writer checks the discussion again before posting. |
| project-checkin     | Project, assist              | Monday at 6 pm local time, with at least 30 minutes of quiet.                                                                                                                                                                                                                                                                                                                       |
| hack-night-reminder | Community or project, assist | Friday at 6 pm local time, one upcoming external Hack Night within six hours and no recent reminder.                                                                                                                                                                                                                                                                                |
| provider-event      | Organizer, suggest or assist | Recheck the website and Discord calendar before submitting a discrepancy draft.                                                                                                                                                                                                                                                                                                     |
| commitment-due      | Project or organizer         | Validate an explicit due time, active memory revision and source.                                                                                                                                                                                                                                                                                                                   |
| reminder            | Organizer                    | Recheck the approved schedule, owner, occurrence, destination and revision.                                                                                                                                                                                                                                                                                                         |

The [minute schedule](../apps/agent/agent/schedules/routines.ts) queues eligible occurrences and recovers stale approvals. The gateway checks the audience, relevance, budget, policy revision and lease again before sending. A human can still reply between the final Discord read and send. An unacknowledged submission stays unknown.

The [bot daemon](../apps/bot/runtime.ts) gets events directly from Discord and schedules work from its own clock. Its [lease](../apps/bot/coordination.ts) protects commands, events and scheduled operations independently of chat. Existing receipt keys preserve deduplication through the move. Jobs claim one Indianapolis wall-clock minute. [Community settings](community-migration.md) govern these workflows independently of conversational initiative.

Only the gateway handles `wack:` approvals. The bot handles its two slash commands and workshop buttons. A mention can still earn reactions on a ship, while only the gateway opens a conversational thread. [Import checks](../apps/bot/tests/isolation.test.ts) verify that only shared utilities cross the source boundary. Both processes share project environment variables, so this split isolates execution and scheduling, not credentials.

## Release and recovery

- Run the [repository gates](../README.md#run-locally) with disposable loopback Redis. [TLA-ts](../apps/agent/verification/README.md) checks finite models, their liveness assumptions and weakened guards. XState paths drive the real persistence tests.
- Before rollout, record the active deployment and bot ID. Verify the allowlist, one writer per daemon, no pending work, and no unresolved approvals, effects or occurrences. The `devver` custom preview runs both daemons on the Wack Hacker project.
- A replacement writer acquires the lease after release or expiry. It resumes admitted work by source and turn. A Discord retry uses the original nonce for at most 90 seconds. Redis keeps delivered, retired and uncertain receipts for 24 hours. If a provider times out after dispatch, reconcile its exact receipt before considering a new attempt.
- Drain before reverting to an older reader. Older versions may reject new progress fields or ignore source guards. Never let an old writer replay unresolved work. Restore the recorded pilot deployment, verify the bot identity, both leases and empty queue, then promote the tested deployment. The [main bot's workflows](community-migration.md) and its incompatible session history require a separate cutover.
