# Research, Discord history and Alexandria

Wack Hacker can look at recent conversation, search the server, recall reviewed facts or research the public web. A question about who made a particular decision should lead back to an original Discord message.

## Searching the server

```mermaid
flowchart TD
    Q[History request] --> D[Discord MCP search, fetch or get]
    Q -->|Explicitly enabled| A[Alexandria MCP]
    A --> R[Research rows or ranked message IDs]
    R -->|Missing channel| O[Open unresolved lead]
    O --> C[Candidate channel and message]
    R --> C
    D --> C
    C --> P[Check access to original room]
    P --> L[Read current Discord message]
    L --> E[Extract content, embeds and supported OCR]
    E --> M[Model receives quoted text and link]
    E --> S[Eve records call ID and source digests]
    S --> V[Recheck on reuse and before delivery]
    V -->|Stale| X[Drop dependent context or withhold answer]
    V -->|Current| Y[Send to original destination]
```

1. [Discord MCP](../../apps/agent/agent/connections/discord.ts) is the default. `search_messages` can search the guild, while `fetch_messages` and `get_message` narrow the context. [Scope checks](../../apps/agent/agent/lib/providers/scope.ts) validate the guild or supplied channels. The rollout list governs where Wack Hacker participates. It is separate from the history access decision on each source.
2. [Alexandria](../../apps/agent/agent/connections/alexandria.ts) requires `ALEXANDRIA_ENABLED=true`, a valid `ALEXANDRIA_MCP_TOKEN` and Discord access. It exposes `alexandria_research` for multi-lead research and `alexandria` for targeted follow-ups. An archive hit is a candidate. When a message lacks coordinates, Wack Hacker opens the lead and checks the returned permalink against the requested ID and guild.
3. [Projection](../../apps/agent/agent/lib/alexandria.ts) checks each distinct Discord result and shares the text budget across the page. A partial page flags skipped or shortened quotes. An empty page returns an empty list. Alexandria has separate limits of eight research quotes or four targeted quotes.
4. [Source access](../../packages/discord/members.ts) resolves public threads through their parent. For other rooms, ordinary members need a source readable with the everyone grant as well as their own and the bot's access. Staff can use their current role. NSFW rooms fail the cross-room check. Same-room reads still depend on current history capability.
5. [Evidence extraction](../../apps/agent/lib/history.ts) fetches the original Discord message by channel and ID. It accepts ordinary messages and replies, rejects webhooks and forwarded references, and extracts content plus selected embed fields. Research OCR is labeled and included only when author, channel, message, edit revision and indexed attachment match. It can contain recognition errors.
6. The model gets author, time, excerpt and Discord link as untrusted quotes. Eve records `discord.history.sources` against the call ID with channel, message and a digest of the validated Discord message. The digest covers the Discord record. OCR accuracy still needs separate verification.

## Thread recaps

For a quick recap, Eve fetches up to 100 messages in the current thread. It excludes the request and newer messages.
The [thread reader](../../apps/agent/lib/history.ts) checks large groups against fresh Discord pages and keeps only requested IDs.
Each quote retains its own digest. Current-thread fetches get 32,000 characters of excerpts and flag the opener. Other Discord lookups share 24,000 characters per page.

After five completed model steps, Eve answers with the available evidence and identifies gaps. Corrections can change the task and resume normal tool use.

## A source changes mid-task

```mermaid
sequenceDiagram
    participant H as Eve harness
    participant E as Session events
    participant D as Discord
    participant G as Gateway
    H->>E: Load surviving source receipts
    H->>D: Recheck permissions and current digests
    alt Source lost or changed
        H->>E: Record history reset
        H->>H: Remove derived exchange and summaries
    else Still visible
        H->>H: Keep supported evidence
    end
    E-->>G: Answer and surviving references
    G->>D: Refresh source checks again
    G->>G: Deliver or withhold the whole result
```

`guardHistory` works backwards through the relevant calls. A failed check retires the affected history through that call, including dependent summaries, while preserving subsequent independent dialogue. A reset event keeps reconstruction consistent across retries. The [channel](../../apps/agent/agent/channels/discord.ts) distinguishes absence of history dependencies from missing receipts. The gateway uses a new permission snapshot for delivery. Even verified history is shared with the readers of the destination. Choose an appropriate room before asking.

## Public web research

```mermaid
flowchart TD
    T[Member turn] --> M[Exa MCP search or fetch]
    R[Scheduled or ambient help] --> B[Public query filter]
    B --> H[Exa HTTP search]
    M --> V[Check returned source URLs]
    H --> V
    V --> S[Bounded excerpts and citations]
```

The [Exa connection](../../apps/agent/agent/connections/exa.ts) needs `EXA_API_KEY` and live public-read access. It checks the search query and objective and restricts fetch arguments. [Public query filtering](../../apps/agent/lib/search.ts) caps text at 240 characters and rejects mention, email and credential patterns as well as recognized environment secrets. These heuristics cannot classify every private fact. Keep queries generic.

The proactive HTTP helper sends the query with a five-result cap and requests highlights. `searchEvidence` retains HTTP(S) URLs without embedded credentials and up to 500 characters of highlights per result. [Ambient research](../../apps/agent/gateway/route.ts) requires a returned source URL in the answer. Empty or unusable results cannot support a verified lookup.

Tests cover [archive and Discord projections](../../apps/agent/tests/alexandria.test.ts), [search filters](../../apps/agent/tests/web-search.test.ts) and [access](../../apps/agent/tests/access.test.ts).
