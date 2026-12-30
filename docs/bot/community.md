# Member requests, moderation and previews

[Member registration](../../apps/bot/members.ts) always includes WACKY preferences and public GitHub previews. Voice needs Groq credentials, cross-room moderation needs the full guild and entry alerts need the public Hack Night room. Each feature receives a scoped Discord event from the bot.

## WACKY role preferences

```mermaid
flowchart TD
    M[Original standalone message] --> P[Exact opt-in or opt-out phrase]
    P --> F[Refetch message, member and role]
    F --> C[Check cosmetic role and current membership]
    C --> W[Renew and change author's role]
    W --> R[React to acknowledge]
```

[The preference handler](../../apps/bot/events/praise.ts) recognizes “wackity hackity praise me” and “wackity hackity go away”, case-insensitively, with optional final period or exclamation mark. Quoted text, forwards, replies and edits cannot opt someone in. The handler checks the original author, role editability, permissions and channel overwrites. It changes only the author's WACKY role. This is separate from organizer requests to manage another member's roles.

## Repeated posts

```mermaid
flowchart TD
    M[Human post] --> S[Per-author two-minute window]
    S --> C{Matching signature in four channels?}
    C -->|No| W[Retain recent metadata]
    C -->|Yes| A[Verify private alert room and lease]
    A --> F[Recheck direct copies, exact text and author]
    F -->|Ambiguous| R[Send or update organizer report]
    F -->|Confirmed| D[Remove verified copies]
    D --> R
    R -->|At least one actual removal| N[Notify author once]
```

[Anti-spam](../../apps/bot/events/anti-spam.ts) is registered only with wildcard scope. Its local map serializes each author's work. Message IDs prevent duplicates. Text and attachment metadata suggest a match across distinct channels. Attachment metadata alone cannot prove byte equality. Ambiguous or stale evidence can produce a report without automatic removal.

The private Community destination and the writer must still be available. The detector counts confirmed prior removals when evaluating later copies. A message already deleted by someone else counts as gone. It cannot justify a DM claiming Wack Hacker removed it. The alert can be edited as the incident develops. A restart loses this in-memory detection window even though Redis event claims may survive.

## BHEE door requests

```mermaid
flowchart TD
    A[Hack Night room or public thread] --> T[Friday 20:00 to Saturday 06:00]
    T --> F[Fresh unedited human request]
    F --> D[Entry decision model]
    D -->|Probability at least 0.9| V[Refresh room, message and writer]
    V --> R[Reply allowing only organizer role ping]
```

[Entry alerts](../../apps/bot/events/bhee-ping.ts) use Indianapolis time and require a message under 90 seconds old. Explicit bot requests and messages already mentioning organizers are skipped. [The decision model](../../apps/bot/events/decision-model.ts) assesses whether someone needs entry. Above the threshold the handler rereads the original and verifies the same author, room, text and eligibility. A source-derived nonce protects the alert.

## Public GitHub code previews

```mermaid
flowchart TD
    L[Eligible Discord link] --> P[Parse GitHub file and line range]
    P --> A[Anonymous public code reader]
    A --> E[Bounded code embeds]
    E --> V[Recheck live source and author]
    V --> D[Reply with previews]
    D -->|Acknowledged| F[Recheck again and suppress original embed]
```

[The code client](../../apps/bot/integrations/github-code.ts) reads anonymously, independently of the organizer GitHub App. It limits previews to three, files to 1 MiB, excerpts to 30 lines and 1,400 code characters, and requests to five seconds. [The handler](../../apps/bot/events/github-code-preview.ts) skips bot-directed traffic and checks source visibility in text channels and supported threads. A failed reply cannot suppress the original embed. An edit or membership change between the two writes can leave the original visible.

## Voice messages

```mermaid
flowchart TD
    O[Discord voice flag and CDN Ogg] --> A[React with microphone and download]
    A --> S{Over 24 MiB?}
    S -->|No| W[Transcribe whole recording]
    W -->|Size rejection| P[Split complete Ogg Opus streams]
    S -->|Yes| P
    P --> C[Transcribe parts concurrently]
    C --> J[Join in order and mark failed parts]
    W -->|Success| R[Reply with transcript]
    J --> R
```

[Transcription](../../apps/bot/events/transcribe-voice-message.ts) sends eligible audio to Groq's `whisper-large-v3-turbo` when `GROQ_API_KEY` is present. It skips bot-directed messages and requires a Discord CDN `.ogg` attachment of at most 100 MiB. [The splitter](../../apps/bot/utils/audio.ts) targets 20 MiB chunks with a ten-part ceiling. A partial result marks missing sections. Total failure gets a short notice. Long transcripts continue across Discord messages. The reply is visible in the source conversation.

Tests cover [membership](../../apps/bot/tests/members.test.ts), [spam detection](../../apps/bot/tests/events/anti-spam.test.ts) and [code previews](../../apps/bot/tests/events/github-code-preview.test.ts).
