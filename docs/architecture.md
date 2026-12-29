# Wack in a multiplayer Discord server

The [Bun gateway](../gateway/index.ts) owns conversational Discord delivery. A second [discord.js daemon](../community/index.ts) handles community events and commands under the same Discord application. Eve runs substantial work in the same Vercel project. The [deployment binding](../vercel.ts) sends gateway requests to its own release. The web service and gateway share configuration. Keep the pilot bot, Redis namespace and Turso database separate from the main bot. After login the gateway reads an impossible channel address through its deployment binding. The “Eve binding verified” log confirms the shared secret and private route without opening a session. The public alias does not expose `/discord`.

## A turn in the room

1. Intake checks the guild, parent channel and trigger. It groups a single speaker's fragments for 620 ms of quiet, up to two seconds or 12 messages. Controls bypass the wait. Until admission, an interrupted burst may be lost.
2. Redis admits source IDs once under a 30-second writer lease. The gateway refetches messages and checks membership. It can include a participant's suggestion without giving them the requester's authority.
3. The [context builder](../gateway/context.ts) follows the reply chain, active branch and speaker. It uses up to 12 relevant messages, or 20 for group discussion, from at most 50 preceding messages. The evidence budget is 6,000 UTF-8 bytes. The router and Eve use [the same projection](../shared/context.ts) for the speaker, origin, capabilities, attributed quotes, verified knowledge, current objective, confirmed progress and artifacts. Eve keeps the latest user message and attachments in their native turn. The [multiplayer examples](multiplayer.md) show delayed recall without a database.
4. A local rule or one tool-free model call decides whether to answer, ask, react, stay quiet or hand off work. Intent and tone describe this turn only. The router sees the speaker, local time, current room, available grants, current work and attributed evidence. A normal answer has a typing indicator and one final reply. Timing and routing stay in logs.
5. Work uses a public thread under the same parent. Eve keys a session by parent, thread, requester and access level. It adds the current origin and quotes, rechecks scoped memory and archive references and applies owner corrections on the next model step. The gateway delivers conversational replies and approval cards.

## Authority and evidence

Keep the two channel lists, bot identity, policy and provider settings identical on the gateway and Eve. The [policy](../shared/policy.ts) intersects the principal, channel, workflow, audience and provider. Each adapter also checks its own credentials, inputs and current grants. The bot's Discord role never grants a member the right to use an adapter.

Public channels default to public reads and creative help. The CMS connection fixes the query to a published Hack Night. Without a CMS credential, Eve checks the published events website. The bot uses the [Purdue Hackers Discord MCP](https://github.com/purduehackers/discord-mcp) calendar and shows members only the next public Hack Night. Organizers can use the full event listing in private channels. The website and Discord may disagree. For privileged access, put the parent in both channel lists, deny View Channel to everyone and grant it only to the Organizer role and the bot or its managed role. The guild policy permits the existing Starship Bots overwrite only in #p-wack-hacker. Keep human members without organizer access out of that service role. The requester must still hold the Organizer role. An administrative override, another person's message, a copied approval or an emoji cannot establish the requester's role.

[Eve connections](../agent/connections/) load provider schemas. [Discord MCP](https://discord.purduehackers.com/mcp) uses the bot token for this environment. Wack checks guild and channel ownership. Announcements, topics and role changes use the gateway’s durable effect path. Both Discord daemons keep their own discord.js event handlers. The [feature map](feature-parity.md) identifies local exceptions and credential requirements.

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

- **History.** Configure the complete Alexandria endpoint and token in [.env.example](../.env.example). The [adapter](../agent/lib/alexandria.ts) uses archive matches to find original messages in the authorized parent or current thread. It rereads Discord, discards stale evidence and includes source links. A prior reply can quote earlier evidence, so the service and writer recheck session references. Missing or changed evidence can require a new thread.
- **Memory.** Ephemeral rooms skip durable capture and lookup. In opted-in rooms, a direct message to Wack can propose a decision, commitment, successful fix or explicitly requested observation even when Wack replies inline. Grouped fragments cannot support one durable claim. Project knowledge stays in its thread by default. Set `projectScope` to `parent` to share verified observations across eligible sibling threads under that parent. Organizer decisions and successful procedures from a parent channel can follow work across rooms with matching organizer audiences. Wack checks the original evidence and both audiences on each disclosure. Private preferences stay with the speaker. Public project reviews exclude preferences. Quotes, retrieved memories and tool output cannot change permissions.
- **Consolidation.** The [Eve schedule](../agent/schedules/dream.ts) checks hourly at minute ten. It expires stale records and considers a bounded batch at 4:10 am Indianapolis time or when the queue reaches 50. The planner compares dated evidence and confirmed operation outcomes across projects in one audience. It can link recurring responsibilities and fixes, flag changed decisions, or propose a synthesis for review. Acceptance of a request does not establish delivery. A transaction checks evidence and revisions. Repeated claims supply no independent authority. Ordinary recall accepts only current verified records with live sources. The writer rechecks before disclosure.
- **Approvals.** The channel policy must grant memory review. An eligible organizer may list pending items and request a review in the original thread. The card displays the exact proposal. A button points to a server record bound to a requester, session, turn, interaction, call, destination, content hash, revision and ten-minute expiry. The gateway checks the click and Eve resumes the same turn. Denial rejects the proposal in the same transaction. A public project requires both memory capabilities, project memory, and a fresh check of the reviewer's organizer role and history access. The requester can approve exact announcements, topic edits and reminder changes in an authorized organizer room. A cosmetic role grant needs a different organizer, an explicit `WACK_GRANT_ROLE_IDS` entry and a fresh check of the role, hierarchy and channel overrides. The gateway [reconciles](../gateway/effects.ts) missing acknowledgements before reporting a result. Use the audit tool to check the requester’s own receipts.
- **Questions.** The gateway binds a direct Discord reply to the requester, original thread, exact prompt and current Eve turn. A question expires after ten minutes. Answering a question cannot approve a write.
- **Files.** [Staging](../shared/artifacts.ts) binds charts and workspace files to the originating audience, requester and turn. Up to nine attachments may total 8 MB. Files larger than 1 MiB use private Vercel Blob. The gateway verifies the bytes and rechecks access before attaching them to the final response. SQL receipts expire after one hour and Blob objects after a day.

## Optional execution

Chat, MCP reads and memory require no Linux VM. The virtual workspace persists per-session files and operation receipts in Turso. A public project needs explicit workspace.virtual and public.create grants. File uploads still require an organizer destination. Native execution requires Turso and the explicit `workspace.native` capability. Eve loads the Sandbox SDK only when executing. The `run` task gets a fresh offline VM and a 20-second command limit.

For a shared organizer computer, reserve a new unique sandbox name and set one verified organizer parent in `WACK_ORGANIZER_SANDBOX_CHANNEL_ID`. The [adapter](../agent/lib/sandbox/native-provider.ts) checks the sandbox identity, audience, persistence, network and mounts on resume. Shared reads require organization.read. Shared writes require organization.draft. The `work` task creates or resumes a named project under `/wack/projects`. Run Bash commands, install dependencies from the [allowed package hosts](../agent/lib/sandbox/native-provider.ts), write scripts and build for up to four minutes per command. Each stop snapshots files and dependencies. Processes end at stop. Import text or binary files from the requesting session by path and SHA-256. Keep credentials outside the VM and run untrusted code in the disposable environment. A [generation record](../migrations/0007_native_lifecycle.sql) pins the audience and sandbox identity. A missing snapshot requires operator intervention. An uncertain write blocks replay until reconciliation. Use [retireComputer and reconcileNative](../agent/lib/sandbox/native-store.ts) with the pinned identity and evidence for the specific operation.

## Scheduled participation

A default deployment has no routines. Use text channels within the configured scope. Organizer routines also require a verified private parent. A channel policy must opt in with a positive daily budget, cooldown and public read and create capabilities. Set `WACK_ROUTINES` to a map such as `{"100000000000000002":{"revision":1,"routines":["unanswered-help"],"optOuts":[]}}`. Change the revision when changing a plan. Scheduled work uses its own principal, occurrence ID and approved policy. Revoking the channel or plan stops a pending submission.

| Routine             | Eligible room                | Final check                                                                                                                                                                                                                                                      |
| ------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| unanswered-help     | Help, project or organizer   | Wait 90 seconds. Suggest offers help on a clear request. Assist can stay quiet, reply, prepare a draft, check the calendar or look up public documentation. Organizer discussions stay out of web search. The writer checks the discussion again before posting. |
| project-checkin     | Project, assist              | Monday at 6 pm local time, with at least 30 minutes of quiet.                                                                                                                                                                                                    |
| hack-night-reminder | Community or project, assist | Friday at 6 pm local time, one upcoming external Hack Night within six hours and no recent reminder.                                                                                                                                                             |
| provider-event      | Organizer, suggest or assist | Recheck the website and Discord calendar before submitting a discrepancy draft.                                                                                                                                                                                  |
| commitment-due      | Project or organizer         | Validate an explicit due time, active memory revision and source.                                                                                                                                                                                                |
| reminder            | Organizer                    | Recheck the approved schedule, owner, occurrence, destination and revision.                                                                                                                                                                                      |

The [minute schedule](../agent/schedules/routines.ts) queues eligible occurrences and recovers stale approvals. The gateway checks the audience, relevance, budget, policy revision and lease again before sending. A human can still reply between the final Discord read and send. An unacknowledged submission stays unknown.

The [community daemon](../community/runtime.ts) gets events directly from Discord and schedules work from its own clock. Its [lease](../community/coordination.ts) protects commands, events and scheduled operations independently of chat. Existing receipt keys preserve deduplication through the move. Jobs claim one Indianapolis wall-clock minute. [Community settings](community-migration.md) govern these workflows independently of conversational initiative.

Only the gateway handles `wack:` approvals. The community client matches command names and their own component prefixes. A mention can still earn reactions on a ship, while only the gateway opens a conversational thread. [Import checks](../tests/community/isolation.test.ts) verify that only shared utilities cross the source boundary. Both processes share project environment variables, so this split isolates execution and scheduling, not credentials.

## Release and recovery

- Run the [repository gates](../README.md#run-locally) with disposable loopback Redis. [TLA-ts](../verification/README.md) checks finite models, their liveness assumptions and weakened guards. XState paths drive the real persistence tests.
- Before rollout, record the active deployment and bot ID. Verify the allowlist, one writer per daemon, no pending work, and no unresolved approvals, effects or occurrences. The `devver` custom preview runs both daemons on the Wack Hacker project.
- A replacement writer acquires the lease after release or expiry. It resumes admitted work by source and turn. A Discord retry uses the original nonce for at most 90 seconds. Redis keeps delivered, retired and uncertain receipts for 24 hours. If a provider times out after dispatch, reconcile its exact receipt before considering a new attempt.
- Drain before reverting to an older reader. Older versions may reject new progress fields or ignore source guards. Never let an old writer replay unresolved work. Restore the recorded pilot deployment, verify the bot identity, both leases and empty queue, then promote the tested deployment. The [main bot's workflows](community-migration.md) and its incompatible session history require a separate cutover.
