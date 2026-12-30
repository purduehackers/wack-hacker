# Durable memory and review

A short-lived reply path can help Wack Hacker understand “that one” without retaining a durable fact. The durable memory system adds source evidence, a review queue and revision checks. Its default channel mode is `ephemeral`.

## What can enter storage

```mermaid
flowchart TD
    A[Direct single message] --> C[Observation filter]
    B[Completed Eve turn] --> C
    B --> R[Match confirmed organizer action and receipt]
    C --> G[Check channel mode, access and scope]
    R --> G
    G --> D[Store candidate and original evidence]
    D --> E[Optional explicit commitment deadline]
    D --> P[Consolidation planner]
    P --> Q[Review queue]
    Q --> H[Organizer selects exact revision]
    H --> T[Discord approval and SQL transaction]
    T --> V[Verified record]
    V --> L[Recall with live evidence checks]
```

- [Capture](../../apps/agent/lib/memory/capture.ts) retains the speaker's wording. The router may classify a settled decision, working procedure or personal commitment. Other notes require an explicit request. The filter strips request prefixes, checks 12–500 characters and rejects sensitive patterns and mass mentions. The first observation for a Discord source owns its admission key. Grouped fragments lack one source that could retract the whole claim.
- [remember](../../apps/agent/agent/tools/remember.ts) proposes a memory. A successful proposal still needs review. [Completed-turn capture](../../apps/agent/agent/lib/memory/receipts.ts) can also derive bounded facts and procedures from confirmed organizer effects when Eve's call and the SQL receipt agree. A provider receipt records a past event and grants no future authority.
- [Scope](../../apps/agent/lib/memory/store.ts) derives from the authenticated subject. New shared rows use public or organizer audiences. Preferences are owner-bound and public member preference capture is refused. Existing project rows retain thread or explicitly shared parent boundaries. Setting a project environment alone cannot expand them.
- The candidate, evidence pointer and any recognized deadline are written together. Observations have a seven-day admission lifetime and other ordinary candidates up to 30 days, capped by an earlier supplied expiry. A verified record's expiry depends on its retained deadline. Expiry is checked on reads as well as during cleanup.

## Consolidation and human review

```mermaid
stateDiagram-v2
    [*] --> candidate
    candidate --> discarded: Filter or expiry
    candidate --> merged: Preserve evidence in target
    candidate --> review: Queue proposal
    review --> rejected: Reject or lose source
    review --> verified: Approve exact revision
    verified --> disputed: Dispute
    disputed --> verified: Resolve
    verified --> superseded: Approve replacement
    verified --> revoked: Revoke or lose evidence
    disputed --> revoked: Revoke or lose evidence
    verified --> expired: Deadline
```

1. [Eve's hourly job](../../apps/agent/agent/schedules/dream.ts) runs at minute 10 in Indianapolis. It also expires artifacts. The 04:10 pass enables daily selection. Other hours can drain queued batches or select a full batch. A disabled deployment or unavailable database yields no consolidation.
2. [The selector](../../apps/agent/lib/memory/dream.ts) expires old evidence and groups compatible material by audience. A batch is bounded by 50 candidates and 20 existing items. It checks sources before calling the [planner](../../apps/agent/lib/memory/planner.ts). The model sees projected content, dates and room numbers.
3. The planner can discard, merge, propose, suggest a replacement or request review. Planning runs outside the SQL transaction. The writer rereads referenced revisions, checks scope, compatibility and evidence limits, and applies the complete valid plan atomically. A replacement leaves the original verified until a human accepts that exact replacement.
4. [review_memory](../../apps/agent/agent/tools/review_memory.ts) lists pending, verified or disputed references. A mutation uses an ID and revision. [Review binding](../../apps/agent/lib/memory/changes.ts) covers the operation, scope and content. Preference text stays off shared cards. The requesting organizer confirms through [the approval protocol](actions.md).
5. A successful review changes the revision and records the decision. A dispute suspends recall until resolution. Revocation removes content. A lost action acknowledgement can be recovered from a matching committed review.

## Recall and revocation

```mermaid
flowchart TD
    T[Meaningful query terms] --> S[Rank verified in-scope rows]
    S --> E[Check every source and receipt]
    E --> V[Read revisions again after network I/O]
    V --> P[Pack bounded evidence for current request]
    P --> R[Keep ID and revision on turn]
    R --> D[Check references again before sending]
    X[Source edit, deletion or moderation] --> I[Invalidate dependent rows]
    I --> E
    I --> D
    D -->|Stale| W[Withhold derived answer]
    D -->|Valid| A[Deliver]
```

[Recall](../../apps/agent/lib/memory/recall.ts) skips greetings and common filler. It scores up to 12 distinct terms by substring matches, then orders by freshness and ID. The query considers up to 20 existing rows. The packed result holds at most eight distinct items under an estimated 2,000-token budget. Review entries cannot participate in ordinary recall.

[Evidence checking](../../apps/agent/lib/memory/evidence.ts) requires every supporting source, including inherited evidence after a merge. [Discord checks](../../apps/agent/lib/memory/discord.ts) use the original author and room. Provider-backed records additionally need their pinned receipt. The revision reread closes the gap while network checks were running. Eve can reconstruct with surviving references, while final delivery requires the whole selected set.

[Gateway listeners](../../apps/agent/gateway/index.ts) revoke evidence on edits, deletes and bulk deletes in tracked rooms. Live checks also cover changes missed while the gateway was offline. For a missing fact, check the original channel mode, review state, audience, evidence, deadline and revision before changing retrieval logic.

Tests cover [capture](../../apps/agent/tests/memory/capture.test.ts), [planning](../../apps/agent/tests/memory/dream.test.ts), [receipts](../../apps/agent/tests/memory/receipts.test.ts), [recall](../../apps/agent/tests/memory/recall.test.ts) and [session reconstruction](../../apps/agent/tests/memory/session.test.ts).
