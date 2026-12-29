# One Wack Hacker for a busy Discord

**Decision for the new branch** · Keep one Wack, one Discord writer, one Eve agent and one Vercel project. Use the gateway for conversation and presentation. Let Eve handle work with native MCP connections and an optional durable virtual shell. Start with no skill tree. Add a short procedure only when a recurring mistake survives a better tool description and a test.

**Release status** · This is a local pilot based on [the renderer recovery fix in #236](https://github.com/purduehackers/wack-hacker/pull/236). It replaces the old application on a branch. Production still needs its community automations. The five conversation phases run on the new stack. See [the rehearsal](../../tests/rehearsal.test.ts) for the local handoff and the [release gates](#release-and-rollback) for the live pilot.

## What a member should experience

| Discord situation                                          | Wack's response                                                                              | What runs                                            |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| “wack u alive?”                                            | “Yep, I'm here.”                                                                             | Local reply. No model, thread or card.               |
| “My receipt printer finally works without my laptop!”      | “Oh nice, what's driving the printer now?”                                                   | One short answer in place.                           |
| “Deploy our rewrite four minutes before demos?”            | “I'd show the working version. Four minutes gives you one practice run.”                     | Give a reason and stop.                              |
| “Can you help me with this?”                               | “What are you trying to make or fix?”                                                        | One concrete question.                               |
| “Do the website and Discord agree on the next Hack Night?” | Check both records and link them, or say which couldn't be checked.                          | Work thread, one authorized Eve turn, two MCP reads. |
| “How's it going?”                                          | State the latest verified fact, with uncertainty if needed.                                  | Read the existing task. No new turn.                 |
| “Actually, only use last year.”                            | Accept a correction from the owner at a safe point. Keep someone else's suggestion separate. | Phase 3.                                             |
| “Thanks” or “I figured it out”                             | A small reaction or quiet.                                                                   | No closing pitch.                                    |

A public thread keeps work in one place. Everyone who can read it can see the result. Wack must check both the caller and the audience.

## Where the design came from

- [Wack Stack](https://github.com/purduehackers/wack-stack/tree/4221c4c8db4394dc03241ad83fbc7acdc7dc451b) puts PH context and remote MCP connections around an existing harness. Keep that division of labor. Its desktop login helpers and hooks stay on the desktop. The old Wack tree had 14 provider specialists, 726 TypeScript tool definitions and 118 procedure files. The branch has zero specialists, two read-only connections and two optional workspace tools.
- The opening voice discussion and [the accepted change in #232](https://github.com/purduehackers/wack-hacker/pull/232) settled the name and tone. Wack Hacker, or Wack, sounds like someone sitting next to you at Hack Night. The early April Fool's experiment was superseded. Drop the character, sarcasm, canned praise, habitual em dashes and automatic agreement. Keep curiosity, practical opinions and the willingness to own a mistake.
- The later five-phase brief applied [Coey's Layers](https://coey.dev/layers) to a shared server. Take the single decision and reply from layer 03, shared verified state from 05 and responsiveness during work from 06. A tool-free call in the gateway can produce an inline answer. Only Eve runs a tool loop. There is no second model rewriting a finished answer.
- The companion `codex/wack-multiplayer` worktree was interrupted before its final validation. It contains work on attention, relationships, the task journal, cooperative updates and behavior tests based on `b6f7f7f7`. The gateway adapts those behaviors and fixtures to a single writer. Preserve [#236's stronger delivery guarantees](https://github.com/purduehackers/wack-hacker/blob/c2fc2816/docs/system/conversation-engine.md) when adding mutable cards. Keep that checkout intact.
- The chat UI review identified an approval appearing ahead of its own narration, followed by the old narration surfacing after cancellation and “try again”. That ordering failure is a regression case for every future approval. Earlier voice measurements belonged to a discarded prompt. Re-evaluate the accepted voice separately.

## Runtime and boundaries

```text
PH Discord
  └─ Bun gateway on one Vercel Daemon
      ├─ address and audience checks, inline decisions, native replies
      ├─ Redis writer lease, expiring reply paths, task summaries and delivery receipts
      └─ authenticated service binding to Eve
          ├─ turn-scoped evidence, corrections and verified activity
          ├─ one queued conversation per parent, thread, speaker and access level
          ├─ Discord scheduled events + published CMS events over MCP
          └─ optional just-bash files and command receipts in Turso
```

The [Vercel harness directory](https://vercel.com/docs/agent-harnesses/harnesses) separates the model loop from the workspace. Eve retains durable sessions, queues, native MCP discovery and the existing Muse Ember 1.1 baseline. AI SDK alone would require more session glue. Pi, fx, OpenCode and nanocode have no compelling advantage for these reads. The documented Codex and Claude Code adapters move the loop into a VM. Reconsider those when running a coding agent becomes a primary job.

**Why keep just-bash?** Wack's small [virtual workspace](../../agent/lib/sandbox) supports jq, QuickJS and Python via WebAssembly with a 10-second cooperative command limit, 3 MiB per file and 4 MiB of file data. No host mounts, native processes, inherited secrets or network. It shares the Function process. Its custom storage persists across workers and deduplicates a retried workflow step. [Eve's stock virtual provider](https://eve.dev/docs/sandbox/just-bash#running-on-vercel-functions) uses instance-local temporary storage. A [separate Linux VM](https://vercel.com/docs/sandbox) is justified for native builds, a browser, FFmpeg or untrusted software. Never execute a model's commands in the gateway.

Across 43 historical Eve sandboxes in iad1 before [#223](https://github.com/purduehackers/wack-hacker/pull/223), median request-to-start was 22 ms and request-to-first-command was 466 ms. Local virtual commands took a median 36 ms initially and 6 ms after that with loopback storage. These are different measurements. In the delay test, adding a second to workspace setup delayed an attachment by a second. Chat and an MCP read finished during prewarming. Keep the [explicit workspace selector](../../agent/sandbox.ts), the provider idle hook and direct authenticated send. Verify zero workspace starts for normal text. Measure time to a visible Discord reply separately.

**Minimum authority.** The gateway resolves the PH guild, parent, author and fresh role. A configured privileged parent and a current Organizer role are both required for tools. Session addresses separate speakers and access levels. Eve accepts the daemon's authenticated [wire contract](../../shared/wire.ts). Every future control must recheck roles and the exact destination. A model cannot supply a principal or widen provider access. Make a new session on access changes. For each new provider, test revoked access, mixed speakers, tool-list outages and forged inputs before rollout.

[Discord MCP](../../agent/connections/discord.ts) pins the guild and disables subscriber counts. [CMS MCP](../../agent/connections/cms.ts) fixes the published Hack Night query, no draft, no ID override, one future record and limited fields. Match by CMS marker, slug or event identity before comparing instants in `America/Indiana/Indianapolis`. The initial real example, [Hack Night 7.13](https://events.purduehackers.com/events/hack-night/7.13) and [its Discord event](https://discord.com/events/772576325897945119/1581672044356051104), agreed on January 15, 2027 at 8 pm Eastern. Don't encode that answer as a reusable fact.

**Adding capabilities.** Next consider read-only GitHub, Linear, Vercel, Sentry, Notion and Figma for specific workflows. Keep Alexandria's explicit Organizer restriction and source visibility. Keep PH-only behavior such as short links and Commit Overflow publication checks in their owning service. Provider hints cannot enforce authorization. A CMS edit with a send flag can contact every RSVP. Withhold all external writes until the caller, exact arguments, approver and effect receipt are enforced in code.

## Discord paints and pings

The gateway owns every visible change. Distinguish what Eve wants displayed from what Discord has acknowledged.

| Moment        | Pilot behavior                                                                                                                          | Required before enabling richer cards                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Addressed     | Decide before creating any message. A greeting is one native reply.                                                                     | No placeholder for quiet, reaction, clarification or quick answers.                                           |
| Work accepted | Reuse an existing public thread or create one from the source. Show typing while working.                                               | Reconcile a lost create response against the source ID. Never spill required work into the parent.            |
| Working       | Show typing. Answer status questions from the last committed update.                                                                    | One editable card only for meaningful activity. Coalesce edits, initially 1.5 s. Skip unchanged frames.       |
| Waiting       | No external mutations or approvals in this pilot.                                                                                       | Flush or discard narration first. Freeze the work card, then send one decision message to the correct person. |
| Settled       | Take committed reply text only. Preserve code and punctuation. Up to 2,000 characters inline, otherwise a complete Markdown attachment. | Retire controls before advancing. Preserve artifacts and use ordered text fallback if the upload fails.       |
| Recovery      | Reload Redis and read the same Eve session. Reuse the source nonce and suppress pings.                                                  | Reconcile the original message, revision, generation and attachments before retrying any edit.                |

Native inline replies use `allowedMentions: { parse: [], repliedUser: false }`. A new thread's first answer is sent inside it without replying across channels. Never let generated role, user or everyone mentions trigger a notification. A future approval can explicitly notify only the intended approver. Check private-thread membership before enabling private work.

The pilot's [ledger](../../gateway/ledger.ts) uses a 30-second writer lease and a compare-and-set on each pending record. It saves a send attempt before calling Discord. A successful send releases the pending row and keeps the source receipt for 24 hours. [Discord's nonce deduplication](https://docs.discord.com/developers/resources/message#create-message) only covers recent messages. Retry an uncertain send for at most 90 seconds. Log the source ID and retire an older ambiguous send without guessing. Pending work currently expires after 30 minutes when the gateway is active. This can lose an answer. Before general release, add an operator recovery queue, bounded retention during outages and a message ID checkpoint. Reconcile old sends before replaying.

For editable cards, restore the [old work-card constraints](https://github.com/purduehackers/wack-hacker/blob/c2fc2816/docs/system/work-cards.md) selectively. Key each update by conversation, request, turn, message generation and strictly increasing revision. Reserve the mutation under the lease before sending. Record each acknowledgement. An interrupted earlier edit can arrive after the final answer. Recover that uncertain message with the #236 irreversible Components V2 transition or use a fresh final message with a separate generation. Never allow an old write to replace a later result. Keep the pilot's single final paint until this race test passes.

For approvals, let Wack propose the action and one useful detail. Derive exact counts, timestamps and targets from the actual operation. Render Cancel and Approve, then collapse them to a receipt with the actor. Reject stale clicks and plain-text “yes”. Cancellation ends that proposal. “Try again” gets a fresh operation and decision. A completed answer cannot prove an action happened.

## Five phases

Three questions stay independent throughout. Did someone address Wack? Which conversation did they mean? Who can act? A participant may contribute evidence without gaining control.

### 1. Answer inline or start work

The [router](../../gateway/route.ts) handles a ping, thanks, a resolved question and simple clarification locally. [Published facts](../../gateway/facts.ts) carry source links and a June 1, 2027 review deadline. Questions about live event details go to Eve for the Discord and CMS comparison. The two readings depend on organizer access and configured credentials.

A single tool-free call can both classify and answer an inline question. The gateway validates the title and chooses the destination. If the caller asks to stay inline and a tool is necessary, Wack explains how to continue. Existing public threads stay in place. Both paths use the [same voice](../../agent/instructions/soul.md). The [offline cases](../../tests/route.test.ts) cover the original voice examples, including the seven-minute video and five-minute slot. The revised ten-minute slot leaves three minutes for questions.

### 2. Understand multi-person discussions

The [relationship index](../../gateway/relationships.ts) lives in the existing Redis namespace. Each parent has at most 48 branches, each with up to 24 recent references. It stores IDs, reply edges, speakers, topic hashes, question expiry, revision and promotion state. Branches expire after 30 minutes of inactivity.

An explicit Discord reply takes priority. For a direct follow-up like “can you do it?”, Wack uses a named topic or a single open question for that speaker. If neither identifies a topic, Wack can use its latest reply to that person in the same channel within 75 seconds. Two equally plausible open questions still need clarification. Later mentions can [recover recent exchanges](../multiplayer.md) without giving the new request control of an older task.

One branch can reserve one [thread on its source message](https://docs.discord.com/developers/resources/channel#start-thread-from-message). A retry recovers the same promotion. Later parent replies point back to the thread.

[Context](../../gateway/context.ts) comes from fresh, authorized Discord reads. The normal limit is 12 messages. A request about the discussion can select 20. Quotes with the speaker, ID, link and time fit within 6,000 UTF-8 bytes. A bystander's unaddressed estimate can contribute to a single open discussion when explicitly requested. A deleted message drops out. The current request stays separate. Eve adds the evidence to that turn only. A parent cannot import a thread's conversation. Eve sessions stay scoped to parent, thread, owner and privilege.

### 3. Keep follow-ups from interrupting work

The [gateway](../../gateway/discord.ts) queues independent work per thread. Each request keeps its own speaker, message ID and session. A status check reads the ledger. Stop requires the owner, original source, session and live turn. A reply to an older result cannot stop a newer task. Wack acknowledges a request to stop and waits for Eve to report cancellation. “Don't publish” also retires an unsent burst.

The [Eve channel](../../agent/channels/discord.ts) writes a correction as a separate event with its actor, source, original request, turn and expected revision. The first accepted correction for each revision wins. Replaying the same source returns its receipt. The [request hook](../../agent/lib/updates.ts) reads these events before the next model step, including changes that arrived during a tool call. The limit is 12 changes of up to 2,000 characters per turn. A correction arriving during the final model call might have no remaining step. The acknowledgement confirms receipt only. Wack never starts another turn to force a change.

Other participants can suggest changes. A suggestion grants no control. Pending interactions block corrections. Approval, connection and reset phrases cannot authorize actions. Collaborator grants and provider writes remain disconnected.

### 4. Talk about verified work while it runs

The [projection](../../agent/lib/progress.ts) reads committed Eve events. The pending job carries requester, thread, objective, session, turn, revision, timestamp, pending input and up to 12 recent milestones. An older event cannot replace a newer projection. The latest delivered task summary survives for 30 minutes without the answer or session ID. A background poll still folds the session stream. Measure that cost in the pilot before adding a cursor for polling.

[Status](../../gateway/controls.ts) distinguishes planned, started, attempted, confirmed, failed and unknown work. An allowlisted read can confirm that Wack checked a source. A workspace operation needs a matching receipt. A completed turn proves nothing about email or role changes. “Did the email go out?” gets “I can't confirm it was sent.” Every shared Discord reply uses the public view, even for organizers. The requester, organizer and internal views remain separate. The daemon rechecks access before delivery.

### 5. Know when to speak

[Attention](../../gateway/attention.ts) starts passive. A leading Discord-confirmed mention or a direct reply brings Wack in. For 75 seconds after a question, its intended speaker can answer without a ping. In a Wack-created thread the initiating owner can use short controls without a mention. Existing group threads require an explicit address. Human replies can supply context quietly. Bot messages, forwards, webhooks and unrelated chatter stay out.

One speaker's fragments wait for 620 ms of quiet with a hard cap of two seconds or 12 messages. Controls bypass the timer. The daemon holds this brief window in memory. A restart during grouping can drop an unfinished request. After admission Redis records the source IDs together. The gateway refetches the originals and refuses edited, missing or inaccessible inputs. Signed attachment URLs stay out of that ledger.

[Uploads](../../agent/lib/uploads.ts) require valid Discord CDN metadata, an authorized origin and a configured organizer workspace. Wack verifies bytes, rejects redirects and gives unsupported files numbered notes. Text, Markdown, CSV, JSON, PDF, PNG and JPEG are supported. The limits are four files, 1 MiB per file and 2 MiB total.

## Acceptance rehearsal

In the [multiplayer rehearsal](../../tests/rehearsal.test.ts), Ray asks for a synth workshop idea. Wack asks how many people. Alex says “probably 30” and Sam adds “15 irons”. A separate question about Hack Night stays out of the plan. One thread survives a lost acknowledgement and restart. A participant checks progress, Alex suggests a change and Ray narrows the request to last year. The fixture pairs 30 people at 15 irons and admits missing costs. Other cases cover role loss, stale controls, queue order, edited messages and interrupted bursts.

Run `bun test` with disposable loopback Redis and `bun run check:discord` for the actual Eve channel with a scripted model and tool. The suite exercises over 75 conversation cases. The fixtures test routing, evidence, voice handoff, permissions and side effects. Live answer quality, factual accuracy and latency still need a pilot. Score usefulness separately from tone. Target a median under two seconds for casual replies, p95 under five seconds and median status under one second. Aim for fewer than 5% unnecessary threads. The gateway logs reply duration and inline model tokens without message text.

## Release and rollback

1. **Stay isolated.** The [Vercel Services](https://vercel.com/docs/services) and [Daemon](https://vercel.com/docs/daemons) integrations are in beta. One root [Vercel configuration](../../vercel.ts) composes an [Eve service](https://eve.dev/docs/guides/deployment/vercel#compose-agents-with-other-vercel-services) and a 1 GiB gateway in iad1. The gateway calls the same deployment's service over an authenticated [binding](https://vercel.com/docs/daemons/config-reference#bindings). Daemons have no inbound application routes. The internal probe measures process liveness only. Remove the daily Sandbox rotation, container registry release workflow and callback dependency together.
2. **Exercise the pilot.** Keep the existing production project and old gateway untouched. Normal Preview and Development environments skip Daemons. Use local Docker and, once authorized, a custom environment that supports Daemons, an isolated bot identity, dedicated credentials, Redis namespace and test channels. Verify the member route, organizer event match, denial, stale Stop, thread creation failure, upload rejection, lost acknowledgement and restart. Confirm the same voice is in the image and the compiled agent. Measure actual Discord timings. Keep production traffic out of fixtures.
3. **Introduce the phases independently.** Use [per-channel switches](../../README.md#conversation-controls). A whole-channel shadow run logs a local decision and performs no model, Discord or Eve actions. A shadow feature leaves the other live features active. Keep issuer, speaker and authorization checks mandatory in every mode. Drain work before disabling a channel.
4. **Account for removed work.** Before replacing production, inventory and deliberately restore or retire onboarding, badges, moderation, Commit Overflow, #ship and #checkpoints reactions, event sync, BHEE access, reminders, transcription, dashboards, slash commands, scheduled posts and the other community jobs. Keep Discord event handlers in the gateway. Use a durable occurrence ID and acknowledgement for scheduled work. Use Eve schedules or a dedicated Daemon only when the job needs one. Preserve access, budgets, audit, opt-outs, approval and second-approver checks. Leave writes disconnected until those tests pass. Do not reset guild commands or erase records during a pilot.
5. **Cut over separately.** Existing production points at `packages/agents`. This branch builds from the repository root. Test the root change in isolation. Drain the old queues, active turns, outstanding approvals and uncertain paints or implement a compatible reader first. The new ledger cannot resume legacy work. Pause the old gateway before enabling this one on the same bot identity. Verify one login and one writer. [Daemon releases can overlap](https://vercel.com/docs/daemons/managing-daemons). Test SIGTERM, a killed writer and replay across versions. Before sending traffic across updates, verify that a new binding can recover the old session or drain it on the old deployment.
6. **Roll back on a bad paint, disclosure or missed recovery.** Stop new admission, capture outstanding IDs, drain or quarantine uncertain sends, disable the new gateway, restore the previous root and deployment, then restart its single gateway. Never resubmit an unresolved write. Keep existing Discord history and database rows intact.
