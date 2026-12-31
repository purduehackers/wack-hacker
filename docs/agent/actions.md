# Approval cards, dispatch and receipts

Eve holds the proposed tool call. Redis tracks which Discord message displays the decision. Turso tracks authorization, who claimed the operation and what the provider confirmed. An approved card alone proves only a decision.

An eligible reversible edit can go directly to authorization. The [provider adapter](../../apps/agent/agent/lib/providers/authorization.ts) binds the same arguments and actor to a `policy:` interaction ID. The actor field identifies the principal whose grant authorized the edit. The audit log marks this decision as `policy`. A retry reuses the original expiry and must still win the dispatch claim.

The adapter checks the requested effect. A Hunter lookup needs no review. Saving a single lead, pinning or unpinning a Discord message, moving a Notion page and creating or updating a GitHub label are reversible edits. Bulk saves and label deletions still need review. A successful lookup alone cannot confirm a lead save.

## One proposal, one card

```mermaid
sequenceDiagram
    participant E as Eve tool
    participant S as SQL
    participant G as Gateway
    participant R as Redis
    participant D as Discord
    E->>E: Pause for review
    G->>E: Poll running turn
    E->>S: Save proposal
    E-->>G: ID, preview, rules and deadline
    G->>R: Claim open revision and reserve nonce
    G->>D: Send review buttons
    D-->>G: Message ID
    G->>R: Save message binding
    D->>G: Actor clicks on original message
    G->>E: respond with actual actor, ID and choice
    E->>S: Recheck and record decision
    E-->>G: Updated interaction state
    G->>D: Edit original card and remove controls
```

1. The [interaction bridge](../../apps/agent/agent/lib/interactions.ts) reconstructs a pending proposal from the open call and its specific adapter. The opening event sets a ten-minute interaction deadline. Repeated polls cannot extend it. The action store separately caps the permitted lifetime at 15 minutes.
2. [Action identity](../../apps/agent/lib/approvals.ts) derives from session, turn and call IDs. A fingerprint additionally binds provider, tool, risk, actor, interaction, destination, revision, expiry and a hash of canonical JSON arguments. Object keys are sorted and array order matters. The SQL record retains hashes. Eve retains the underlying call for reconstruction.
3. [Gateway interactions](../../apps/agent/gateway/interactions.ts) serialize reviews for a turn. The button carries a choice and opaque action ID. The live job, original Discord message, expected actor relationship and current access must match. A forwarded card, unrelated message or a plain text “yes” cannot grant the operation.
4. [Rendering](../../apps/agent/gateway/paint.ts) tracks desired and applied revisions. Revision 1 creates a proposal with a stable nonce. Revision 2 edits that message into a closed receipt. A later poll cannot reopen it. An abandoned claim can be taken over after 15 seconds within the original nonce window. The first card closes before another call gets its own message.
5. A failed acknowledgement can replay the same actor and decision. Changing the arguments or choosing the opposite outcome cannot reuse the grant. The reviewer is the responder. The original requester remains the session owner.

## The durable write

```mermaid
stateDiagram-v2
    [*] --> authorized: Eligible edit
    [*] --> pending: Propose
    pending --> denied: Decline
    pending --> expired: Deadline
    pending --> invalidated: Cancel or supersede
    pending --> authorized: Valid approval
    authorized --> invalidated: Stop, stale or conflict
    authorized --> executing: Atomic claim
    executing --> confirmed: Provider evidence
    executing --> failed: Definite failure
    executing --> unknown: Lost acknowledgement or stale claim
    unknown --> confirmed: Independent proof
    unknown --> failed: Definitive rejection
```

[ActionStore](../../apps/agent/lib/actions.ts) changes `authorized` to `executing` with a conditional update. It checks the fingerprint, reviewer, expiry and competing executing or unknown operations with the same provider, tool, destination and argument hash. Only the worker that wins the claim may dispatch. Reading `executing` confers no right to send.

| Execution owner                                                                                                                       | What happens after the click                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Local integration](../../apps/agent/agent/tools/integrations.ts)                                                                     | Eve resumes the tool. It reconstructs the approved request, calls `dispatch`, invokes the adapter once and classifies its acknowledgement.                                         |
| [Remote MCP connection](../../apps/agent/agent/lib/providers/connection.ts)                                                           | The approval callback validates scope again and claims before allowing the call. The connection can pass the action ID as an idempotency key. Output projection settles the claim. |
| [Gateway Discord effect](../../apps/agent/gateway/effects.ts)                                                                         | The current Discord writer matches payload, preview, destination, turn and fingerprint, claims and dispatches. Eve waits for the outcome before resuming that approved operation.  |
| [Memory review](../../apps/agent/agent/lib/memory-interaction.ts) and [reminders](../../apps/agent/agent/lib/reminder-interaction.ts) | Dedicated adapters bind the requested state transition to the call and validate the relevant object or revision.                                                                   |

Stopping a turn invalidates open or authorized proposals. It preserves evidence for operations already claimed. The [receipt classifier](../../apps/agent/agent/lib/providers/receipt.ts) distinguishes accepted, created, applied and delivered outcomes. Acceptance of an invitation or email is insufficient evidence of membership or delivery.

## Discord announcements, topics and roles

```mermaid
flowchart TD
    A[Approved organizer_action] --> C[Match SQL row and live gateway lease]
    C --> D[Refresh destination and bot permissions]
    D --> N[Announcement with enforced nonce]
    D --> T[Compare previous topic then edit]
    D --> R[Check role, recipient and channel overwrites]
    R --> M[Grant or revoke through Discord MCP]
    N --> P[Inspect provider acknowledgement]
    T --> P
    M --> P
    P -->|Verified| Y[Confirmed receipt]
    P -->|Unclear| U[Quarantine and inspect]
    U --> H[Live message or matching audit entry]
    H -->|Proof| Y
    H -->|No proof| X[Keep unknown]
```

[Typed effects](../../apps/agent/lib/effects.ts) bind an explicit text channel or default to the originating parent. A different channel requires another access check. [The writer](../../apps/agent/gateway/effect-provider.ts) refreshes bot identity, guild, target and permissions at execution.

- **Announce** permits at most 1,800 characters. It reserves a nonce, posts via Discord REST with mentions, embeds and notifications suppressed, and checks the returned message. [The event observer](../../apps/agent/gateway/announcement-receipts.ts) can preserve a nonce-bearing create event when HTTP acknowledgement is lost. Recovery refetches the witnessed ID or inspects recent messages for matching evidence.
- **Topic** requires Manage Channels and equality with the supplied previous value before invoking `edit_channel`. Both old and new text are part of the review. This preflight cannot prevent another writer from racing the subsequent provider call.
- **Grant or revoke** requires two distinct admins and another human recipient. The role must be editable, unmanaged, have zero guild permissions and have no channel overwrite. The guild, organizer, project service and admin roles are protected. The member must be manageable and in the expected starting state.

After 60 seconds an abandoned Discord execution can be moved to unknown for inspection. For topic or role recovery, the writer looks for the bot's matching audit action, target, reason containing the action ID and exact changes. Current membership or matching topic text alone cannot identify the writer. A missing audit permission can leave an effect unconfirmed.

## Handling an uncertain result

Keep the original call and receipt. [Turn reconciliation](../../apps/agent/agent/lib/providers/reconcile.ts) compares the original approved call to the SQL fingerprint and inspects stored provider output. A phack.rs lookup can verify a particular redirect. [Audit status](eve.md) can answer a narrow question about an original Discord effect. If neither establishes the outcome, inspect the provider before considering a new request. Deleting the row removes duplicate protection.

Tests cover [action races](../../apps/agent/tests/actions.test.ts), [card revisions](../../apps/agent/tests/paint-card.test.ts), [interaction recovery](../../apps/agent/tests/interactions.test.ts) and [effect evidence](../../apps/agent/tests/effect-provider.test.ts).
