# Personal workspaces and native computers

A member can ask Wack Hacker to analyze a CSV, run a native program or continue a project. The path determines who can read the files later and whether a retry can replay an operation. Both execution backends require configured SQL storage.

| Path                            | Files and audience                                                                                    | Execution                                                                                    |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `bash` and `write_file`         | Personal snapshot keyed by bot, guild and Discord user, across Eve sessions                           | Fresh just-bash interpreter with curl and public internet access, ten seconds                |
| `native` with `run`             | New disposable Linux VM, separate from personal and team files                                        | Unrestricted outbound internet access, four minutes per command                              |
| `native` with organizer project | Named computer shared by authorized organizers across conversations, under `/wack/projects/<project>` | List, read, import or work with the same internet access and command time as a disposable VM |

A new thread changes the Eve address. It **does not clear the personal filesystem**. A project slug organizes files on the shared disk. It gives no isolation from other organizers with access to that computer.

## Virtual commands

```mermaid
sequenceDiagram
    participant E as Eve
    participant W as Workflow steps
    participant S as Workspace store
    participant B as Fresh interpreter
    E->>W: bash or write_file
    W->>S: Open personal scope and pin generation and revision
    W->>S: Look for matching call receipt
    alt Matching replay
        S-->>E: Saved result
    else First attempt
        W->>B: Restore validated snapshot
        B->>B: Execute or compare expected file hash
        B-->>W: Candidate files and result
        W->>W: Check protected paths, limits and cancellation
        W->>S: Commit snapshot and receipt atomically
        S-->>E: Result or revision conflict
    end
```

1. [The sandbox provider](../../apps/agent/agent/lib/sandbox/provider.ts) prepares seed bytes at build time. Runtime derives the [owner and operation identity](../../apps/agent/agent/lib/sandbox/operation.ts) from authenticated session fields. It opens or resumes a generation. A legacy session-scoped checkpoint can seed the personal workspace. Ending an Eve conversation need not delete the owner's files.
2. [Workflow steps](../../apps/agent/agent/lib/sandbox/workflow-steps.ts) checkpoint the reference before a mutation. The generation distinguishes a replaced workspace. The revision distinguishes changes within one generation. Session, turn, call and tool identify the operation, with workflow-run ownership checked separately.
3. [Execution](../../apps/agent/agent/lib/sandbox/effects.ts) checks for an existing matching receipt before comparing revisions. A completed call remains replayable after later successful edits. Changed arguments, a different owner or a stale generation cannot reuse that result.
4. [The shell](../../apps/agent/agent/lib/sandbox/shell.ts) starts in `/workspace` without host mounts, inherited secrets or a host command bridge. It runs inside Eve, so curl excludes private and loopback addresses on the host network. Only files cross calls. `write_file` uses `expectedSha256` for full-file replacement or `missing` for creation. A hash mismatch leaves the old content intact.
5. [Snapshot validation](../../apps/agent/agent/lib/sandbox/snapshot.ts) covers canonical paths, duplicate entries, implicit parents, symlink containment and encoded size. Persistent roots are `/workspace`, `/home` and `/tmp`. [Eve staging](../../apps/agent/agent/lib/sandbox/session.ts) protects `/workspace/.eve` and `/home/wack/.agents`. Copy an input into a working file to transform it.
6. [WorkspaceStore](../../apps/agent/agent/lib/sandbox/store.ts) commits the next revision and immutable operation receipt together. After an ambiguous commit it checks the receipt. A competing revision requires a fresh inspection. Cancellation before commit discards the private candidate state. A shell exit code is part of the result, so inspect it before treating an operation as successful.

| Virtual limit                    | Value                               |
| -------------------------------- | ----------------------------------- |
| File and total snapshot contents | 3 MiB per file, 4 MiB total         |
| Encoded snapshot and entries     | 6 MiB and 1,024 entries             |
| Command source and output limits | 64 KiB source, 256 KiB output limit |
| Path size                        | 1,024 bytes                         |
| Operation receipt budget         | 512 slots, 16 MiB total             |

## Native execution and restart

```mermaid
flowchart TD
    I[Validate task and live access] --> R[Reserve operation in SQL]
    R -->|Completed replay| E[Return recorded exit code]
    R -->|Busy or unknown| H[Hold for evidence]
    R -->|Fresh| K{Project selected?}
    K -->|No| V[Create disposable VM with internet access]
    K -->|Yes| B[Bind name, audience and generation]
    B --> S[Apply outbound policy and create or resume the pinned VM]
    S --> P[Validate session and close exposed ports]
    V --> A[Recheck caller and run]
    P --> A
    A --> F[Stop session and check snapshot if shared]
    F --> D[Settle SQL receipt]
    D --> O[Recheck before returning output]
```

[Discovery](../../apps/agent/agent/tools/native.ts) offers scratch execution to eligible root sessions. `WACK_ORGANIZER_SANDBOX_NAME` selects one team computer. `WACK_ORGANIZER_SANDBOX_CHANNEL_ID` preserves a prior disk tag when needed, otherwise the tag defaults to the guild. The tag cannot grant access. Shared reads need organizer and native capabilities. Work needs draft access. Import additionally needs the personal workspace.

[Task construction](../../apps/agent/agent/lib/sandbox/native-program.ts) validates project and file names. Import verifies a personal file's digest before transferring it as data. Export is an internal read for [reply staging](files.md).

[The provider](../../apps/agent/agent/lib/sandbox/native-provider.ts) uses [Vercel's `allow-all` policy](https://vercel.com/docs/sandbox/concepts/firewall) for both VM types. It updates a bound computer's previous policy before resuming the same snapshot. Outbound access gives commands a way to send any files they can read to external sites. The VM receives no bot credentials or host mounts. The provider removes unexpected public ports and pins one session. A five-minute session leaves time for setup and shutdown. A shared run must stop with a created snapshot.

[Native reservation](../../apps/agent/agent/lib/sandbox/native-store.ts) precedes the provider call. A lost create acknowledgement permits recovery against the same binding. It cannot authorize a replacement computer. An existing completed operation returns its recorded exit code without re-executing the program. If [execution](../../apps/agent/agent/lib/sandbox/native.ts) cannot prove stop or settlement, investigate the provider operation and generation before resolving it. Operator reconciliation accepts evidence of completion or absence. Retiring an idle generation preserves its snapshots.

Tests cover [virtual replay](../../apps/agent/tests/workspace/durable-bash.test.ts), [snapshot boundaries](../../apps/agent/tests/workspace/sandbox-snapshot.test.ts), [store races](../../apps/agent/tests/workspace/sandbox-store.test.ts) and [native lifecycle](../../apps/agent/tests/workspace/native.test.ts).
