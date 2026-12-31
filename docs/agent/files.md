# Uploads, generated files, charts and public media

A member upload becomes protected input. A generated attachment belongs to one Discord answer. Public media has a separate explicit publication operation.

## From Discord to Eve

```mermaid
flowchart TD
    M[Original messages in fragment order] --> F[Attachment metadata]
    F --> A[Authenticated request, correction or answer]
    A --> W{Virtual workspace available?}
    W -->|No| N[Per-file explanation]
    W -->|Yes| C[Validate CDN URL, channel, ID and expiry]
    C --> B[Check available workspace storage]
    B --> V[Check response type, exact bytes and format]
    V -->|Valid| E[Numbered Eve file part]
    V -->|Invalid| N
    E --> S[Protected attachment directory]
    N --> T[Append notes to request]
```

[Collection](../../apps/agent/lib/attachments.ts) preserves order and leaves user paths and proxy URLs behind. [Preparation](../../apps/agent/agent/lib/uploads.ts) requires a signed, unexpired Discord CDN URL with the correct channel and attachment ID. It refuses redirects, counts actual streamed bytes and verifies expected type and signature or UTF-8 content.

Downloads use the workspace storage limits of 3 MiB per file and 4 MiB total. Only verified downloads spend that budget. Supported types include text, Markdown, CSV, JSON, PDF, JPEG, PNG, MP3, WAV, Ogg, WebM, MP4 and M4A. Successful parts receive names such as `upload-1.csv`. Unsupported files produce notes.

Answers and amendments write verified files to protected workspace paths before the turn resumes. The native tool can copy a selected attachment to `/tmp/attachment` for processing. Native commands retain the last 16 KiB of each output stream and preserve the exit status.

The [badge SVG](../bot/badges.md) and [voice note](../bot/community.md) handlers read their own Discord inputs separately.

## From tool result to Discord attachment

```mermaid
flowchart TD
    V[Personal file plus SHA-256] --> P[publish_artifact]
    N[Organizer project export] --> P
    C[render_chart] --> S[Stage immutable files]
    A[commit_overflow_pfp] --> S
    P --> S
    S --> Q[Reserve scoped SQL receipt]
    Q -->|Up to 1 MiB| I[Inline base64 bytes]
    Q -->|Over 1 MiB| B[Private Blob object]
    I --> R[Eve tool receipt]
    B --> R
    R --> M[Select latest named files for this turn]
    M --> D[Gateway verifies scope, access and bytes]
    D --> F[Send final answer and files together]
```

1. [publish_artifact](../../apps/agent/agent/tools/publish_artifact.ts) accepts a constrained path, description and digest. A virtual export reads the pinned workspace revision and requires a regular, non-executable file under `/workspace`. The native path reads a selected organizer project. A changed digest fails the request. This tool stages a reply attachment.
2. [Staging](../../apps/agent/agent/lib/artifacts.ts) checks the Discord session and access around file preparation. [The delivery store](../../apps/agent/lib/artifacts.ts) binds the bot, caller, source, destination, session, turn and origin to the stored file. A duplicate worker can verify the first writer's bytes. It cannot overwrite them.
3. Small files live in `discord_artifacts`. Larger files require a private store shared by Eve and the gateway, using `BLOB_READ_WRITE_TOKEN` or the `ARTIFACT_READ_WRITE_TOKEN` fallback. The SQL receipt expires after an hour. Blob puts request one-day expiry. [Hourly cleanup](../../apps/agent/agent/schedules/dream.ts) removes expired SQL rows.
4. Eve selects completed staging results for the same turn. A later file of the same name replaces an earlier revision. The final manifest allows at most nine unique files totaling **8,000,000 bytes**. The gateway can attach an additional `wack.md` for a long reply.
5. Delivery checks the manifest against live capabilities and verifies each file's size and fingerprint. Authorization is checked after downloads as well. A staged milestone means the bytes are available for retrieval. Only the Discord message ID proves delivery. If a file is missing or changed, the gateway can withhold the batch and give a safe explanation.

### Charts and avatars

```mermaid
flowchart TD
    T[Ordered rows and source] --> V[Validate chart and units]
    V --> S[Draw SVG]
    S --> P[Rasterize PNG with Sharp]
    V --> C[Escape spreadsheet fields for CSV]
    S --> B[Stage named batch]
    P --> B
    C --> B
```

[render_chart](../../apps/agent/agent/tools/render_chart.ts) takes supplied rows, title, source and alt text, with optional period, labels, units and theme. [The renderer](../../apps/agent/agent/lib/artifact-chart.ts) supports bar, stacked bar, line, area, scatter, histogram, heatmap and donut charts. The input cap is 512 rows. Histograms count numeric x values. Heatmaps use a separate cell value. Revisions replace `chart.png`, `chart.svg` and `chart.csv` together by name. The CSV escapes formula-like text.

[Commit Overflow avatars](../../apps/agent/agent/tools/commit_overflow_pfp.ts) resolve a Discord profile picture, generate a dithered PNG and optionally reuse hat placement for 24 hours in Redis by requester, session and member. The resulting attachment leaves the account unchanged.

## Explicit public media

```mermaid
flowchart TD
    A[Approved publish_media call] --> U[Refetch numbered attachment and verify author]
    A --> R[Resolve scoped media ID]
    U --> P[Copy into private artifact store]
    P --> V[Check owner, scope, expiry, length and digest]
    R --> V
    V --> B[Write or reuse public Blob URL]
    B --> S[Pin retained media row]
    S --> E[Use URL in another approved operation]
```

[Public media](../../apps/agent/agent/lib/providers/media.ts) takes a one-based attachment number on the original request or a prior scoped media ID. It rejects datasets. [The media store](../../apps/agent/agent/lib/providers/lib/artifacts/store.ts) uses `agent_artifacts` and a private Blob token, with a 30-day retention window for ordinary unretained files. Publication uses `ARTIFACT_PUBLIC_READ_WRITE_TOKEN` and pins the public URL. A later Buffer post or CMS mutation is a distinct action. [Dataset snapshots](../../apps/agent/agent/lib/providers/lib/artifacts/datasets.ts) retain source and completeness for analysis and never become public via this operation.

Tests cover [CDN validation](../../apps/agent/tests/uploads.test.ts), [reply receipts](../../apps/agent/tests/artifacts.test.ts) and [chart output](../../apps/agent/tests/artifact-chart.test.ts).
