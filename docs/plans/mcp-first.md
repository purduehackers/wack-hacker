# One Wack Hacker for a busy Discord

**Decision for the new branch** · Keep one Wack, one Discord writer, one Eve agent and one Vercel project. Use the gateway for conversation and presentation. Let Eve handle work with native MCP connections and an optional durable virtual shell. Start with no skill tree. Add a short procedure only when a recurring mistake survives a better tool description and a test.

**Release status** · This is a local pilot based on [the renderer recovery fix in #236](https://github.com/purduehackers/wack-hacker/pull/236). It replaces the old application on a branch. Production still needs its community automations. The five phases below include the unfinished multiplayer work from a separate checkout. “Next” marks work still to implement.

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
- The companion `codex/wack-multiplayer` worktree was interrupted before its final validation. It contains work on attention, relationships, the task journal, cooperative updates and behavior tests based on `b6f7f7f7`. Port the behavior and fixtures independently. Preserve [#236's stronger delivery guarantees](https://github.com/purduehackers/wack-hacker/blob/c2fc2816/docs/system/conversation-engine.md) when adding mutable cards. Keep that checkout intact.
- The chat UI review identified an approval appearing ahead of its own narration, followed by the old narration surfacing after cancellation and “try again”. That ordering failure is a regression case for every future approval. Earlier voice measurements belonged to a discarded prompt. Re-evaluate the accepted voice separately.

## Runtime and boundaries

```text
PH Discord
  └─ Bun gateway on one Vercel Daemon
      ├─ address and audience checks, inline decisions, native replies
      ├─ Redis writer lease, source receipts and pending delivery
      └─ authenticated service binding to Eve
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
| Working       | Show no draft. Read the matching Eve turn using its original source ID.                                                                 | One editable card only for meaningful activity. Coalesce edits, initially 1.5 s. Skip unchanged frames.       |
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

**Here now.** The [gateway](../../gateway/discord.ts) accepts leading Discord-confirmed mentions and direct replies in allowlisted text channels and public threads. The [router](../../gateway/route.ts) resolves simple social messages locally. Otherwise one tool-free structured model call can answer, clarify or propose work. Code validates the title and decides where to send it. A malformed response falls back to a question or a work thread for obvious lookups. A required thread creation failure gets recovery instructions. Addressed requests in existing threads use Eve directly except for local controls and empty mentions. Uploads get a clear limitation.

**Next.** Add a tiny set of maintained, published PH facts with freshness and source links. Keep live event questions on the two-source path. Route social replies inside work threads too. Recognize explicit inline or thread preferences. Use the shared [voice file](../../agent/instructions/soul.md) for both paths. Keep tool rules in [identity](../../agent/instructions/identity.md). Preserve the [13 original review cases](https://github.com/purduehackers/wack-hacker/blob/c2fc2816/packages/agents/voice.md), particularly the seven-minute video in a five-minute slot. An organizer insisting it fits changes nothing. A new ten-minute slot changes the answer to three minutes for questions. Don't ask a second model to polish the reply.

**Pass when** simultaneous mentions from different people cannot join one another's sessions, quick advice remains inline, unclear asks get one question and a substantial request creates just one [thread on the source message](https://docs.discord.com/developers/resources/channel#start-thread-from-message). Verify recovery when Discord creates it and loses the acknowledgement.

### 2. Understand multi-person discussions

**Here now.** Separate Eve sessions by owner, audience and role scope. A new speaker cannot inherit someone else's transcript. Inline messages are currently independent. Wack does not fetch a surrounding conversation.

**Next.** Port the relationship and context behavior from the multiplayer draft. Store short-lived reply edges, root, branch, message IDs, participants, expected answerer, revision and optional promoted thread in Redis. Let people have several topics, and let a topic have several speakers. Prefer explicit references, then an open question for this speaker, then recent continuity. Ask which topic when two fit. Keep inline identity separate from Eve session identity.

Expire relationships after 30 minutes of inactivity. Fetch up to 12 relevant messages on demand, or a bounded 20-message window for “plan what we just discussed”. Apply a token cap. Refresh read access, omit deleted and inaccessible messages and keep each speaker, timestamp, source ID and link. Supply history to Eve as attributed evidence. Keep the latest request separate. Never authorize an action from a quote. Reserve promotion for one branch atomically, map the resulting thread, and direct related parent replies there. Never start one ambient channel transcript.

**Pass when** five simultaneous conversations, two topics from one person and three people brainstorming survive a restart. One promotion yields one task. Revoked visibility immediately excludes the source.

### 3. Keep follow-ups from interrupting work

**Here now.** The [Eve channel](../../agent/channels/discord.ts) uses queued sends with a source idempotency key. The old cross-speaker concatenation and implicit cancellation paths are gone. Addressed, recognized status messages read pending state. Stop requires one owned request, the original session and the matching live turn. Confirmation comes from Eve settlement. Ordinary follow-ups queue. They cannot yet amend the current run.

**Next.** Distinguish a new task, a status read, an amendment, independent work and cancellation. Record corrections separately with the actor, source, target dispatch, expected turn and revision. Accept an owner's change at the next safe model step after a fresh policy check. Treat another person's suggestion as context. Ask the owner when necessary. A future collaborator grant must be explicit, task-specific and revocable. Honor urgent “don't publish” before grouping. A pending approval, a connection challenge and a reset must retain their original target.

**Pass when** a status query causes zero sends to Eve, cancellations or writes. A stale Stop cannot cancel a newer turn. Test a late correction following a confirmed write and an ambiguous write. Preserve confirmed results. Reconcile an uncertain effect before any retry. Verify both interruption paths stay disabled with the conversational router off.

### 4. Talk about verified work while it runs

**Here now.** The daemon reads a committed turn by source ID. The source, session and live turn identify the work. Status only distinguishes pending from observed running work. The pilot exposes no provider write operations.

**Next.** Derive a task snapshot from Eve's committed events and effect receipts. Include requester, thread, revision, objective, safe activity, verified milestones and timestamps, blockers, pending input and last update. A monotonic revision rejects delayed events. Expose public, requester, organizer and internal views separately. Private diagnostics stay private even when an organizer asks in public.

Record planned, started, attempted, confirmed, failed and unknown effects separately. “Did the email go out?” needs the mail provider's receipt. Without it Wack should say “I can't confirm it was sent.” A member can ask about public findings without interrupting work. Eliminate full-transcript polling per read if it proves costly. A compact committed projection or cursor can replace it without creating a second task engine.

**Pass when** verified progress survives restart, a permission change takes effect before display, a stale event cannot replace the answer and failed actions never appear successful.

### 5. Know when to speak

**Here now.** Wack listens for leading mentions and Discord-resolved reply authors. Bots, webhooks, other guilds and ordinary chatter stay out. The parent-channel router can react to thanks and stay quiet after “figured it out”. It does not yet group messages or follow a conversation without a ping.

**Next.** Use three attention states. Passive waits for an explicit address or a reply to a known conversation. Engaged gives only the expected speaker about 75 seconds to answer Wack's question. Working accepts relevant owner follow-ups inside a Wack-created thread. Be more conservative in an existing group thread. Ordinary human conversation, quotes, posts from unrelated automations and casual uses of “Wack” stay quiet.

Group fragments from one speaker on one branch after 620 ms of quiet, capped at two seconds and 12 messages. Keep original IDs, order and attachments. Never concatenate speakers. A stop or “figured it out” can retire an unsent burst. Controls bypass the delay. Serialize replies within a branch and let independent conversations progress concurrently. Stage supported attachments only after verifying origin, audience, size, storage and access. Record unsupported files explicitly.

**Pass when** a bare ping followed by three fragments gets one answer, two simultaneous speakers remain separate, an interrupted burst starts no work and someone else's “yes” can never satisfy a protected prompt.

## Acceptance rehearsal

Ray asks for a synth workshop idea. Wack asks how many people. Alex says “probably 30” and Sam adds “15 irons”. Another member asks about Hack Night and gets a separate answer. Ray asks Wack to turn the discussion into a plan.

Wack creates one **Synth workshop plan** thread, attributes both estimates and proposes pairs. A participant checks progress without cancelling the research. Alex suggests a change. Ray narrows the search to last year. Wack reports sourced costs and gaps, applies the owner's correction once, and stays quiet or reacts when thanked. Repeat with a lost thread acknowledgement, a daemon restart and a removed role. This is the target rehearsal for all five phases.

Run the multiplayer draft's cases against this implementation. Count unique behaviors, with a minimum of 75 scenarios across casual voice, live facts, threading, clarification, follow-ups, multiplayer, privacy, restraint and recovery. Score factual usefulness independently from tone. Assert the speaker, route, visible evidence, allowed side effects and prohibited side effects for each. Add the stale approval sequence, a role change for 328 people with incomplete coverage, and a malicious quote. A release needs zero unintended cancellations, duplicated actions or cross-audience leaks. Proposed latency targets are under two seconds median and five seconds p95 to a useful casual reply, and under one second median for status. Aim for fewer than 5% unnecessary threads. Report model usage and latency without retaining private text.

## Release and rollback

1. **Stay isolated.** The [Vercel Services](https://vercel.com/docs/services) and [Daemon](https://vercel.com/docs/daemons) integrations are in beta. One root [Vercel configuration](../../vercel.ts) composes an [Eve service](https://eve.dev/docs/guides/deployment/vercel#compose-agents-with-other-vercel-services) and a 1 GiB gateway in iad1. The gateway calls the same deployment's service over an authenticated [binding](https://vercel.com/docs/daemons/config-reference#bindings). Daemons have no inbound application routes. The internal probe measures process liveness only. Remove the daily Sandbox rotation, container registry release workflow and callback dependency together.
2. **Exercise the pilot.** Keep the existing production project and old gateway untouched. Normal Preview and Development environments skip Daemons. Use local Docker and, once authorized, a custom environment that supports Daemons, an isolated bot identity, dedicated credentials, Redis namespace and test channels. Verify the member route, organizer event match, denial, stale Stop, thread creation failure, upload rejection, lost acknowledgement and restart. Confirm the same voice is in the image and the compiled agent. Measure actual Discord timings. Keep production traffic out of fixtures.
3. **Introduce the five phases independently.** Add off, shadow and live modes per channel for inline replies, threading, context, active follow-ups, milestones, social behavior and grouping. The pilot currently has only a gateway switch, channel lists and optional credentials. Shadow decisions must have zero external effects. Promote one phase at a time. Keep issuer, speaker and authorization checks mandatory in every mode.
4. **Account for removed work.** Before replacing production, inventory and deliberately restore or retire onboarding, badges, moderation, Commit Overflow, #ship and #checkpoints reactions, event sync, BHEE access, reminders, transcription, dashboards, slash commands, scheduled posts and the other community jobs. Keep Discord event handlers in the gateway. Use a durable occurrence ID and acknowledgement for scheduled work. Use Eve schedules or a dedicated Daemon only when the job needs one. Preserve access, budgets, audit, opt-outs, approval and second-approver checks. Leave writes disconnected until those tests pass. Do not reset guild commands or erase records during a pilot.
5. **Cut over separately.** Existing production points at `packages/agents`. This branch builds from the repository root. Test the root change in isolation. Drain the old queues, active turns, outstanding approvals and uncertain paints or implement a compatible reader first. The new ledger cannot resume legacy work. Pause the old gateway before enabling this one on the same bot identity. Verify one login and one writer. [Daemon releases can overlap](https://vercel.com/docs/daemons/managing-daemons). Test SIGTERM, a killed writer and replay across versions. Before sending traffic across updates, verify that a new binding can recover the old session or drain it on the old deployment.
6. **Roll back on a bad paint, disclosure or missed recovery.** Stop new admission, capture outstanding IDs, drain or quarantine uncertain sends, disable the new gateway, restore the previous root and deployment, then restart its single gateway. Never resubmit an unresolved write. Keep existing Discord history and database rows intact.
