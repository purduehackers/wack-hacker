# Durable workspaces

The root agent and all specialists use `wack-durable-bash`. Each Eve session
owns a small virtual filesystem in Turso. The Discord gateway runs separately
in Vercel Sandbox. Integration tools retain their own credentials and approval
policies.

## Deployment checks

1. Before new sessions use the workspace, follow the
   [database runbook](database.md). Verify migration
   `0002_workspace_receipts.sql` and both workspace tables in the selected Turso
   database. If a draft receipt migration ran previously, reconcile its ledger
   and schema on a clone first. Earlier files retain their old namespace.
2. Keep `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` on the agent deployment.
   The web client requires a network URL such as `libsql://...` or
   `https://...`. It rejects local `file:` URLs. Never put credentials in
   prepared files, workflow inputs or commands.
3. From the repository root run the offline checks below. Node 24 must be on
   the path for the worker probe. Skip environment validation only for an
   isolated local build.
4. Exercise a new session on the preview. Confirm a member cannot discover
   `bash` or `write_file`. As an organizer, create a small text file, append
   once, read it across turns and end the session. Check that cleanup removed
   the file contents and receipts.

```sh
cd packages/agents
bun test scripts/tests/durable-bash.test.ts scripts/tests/sandbox-*.test.ts
SKIP_ENV_VALIDATION=1 bun run build
bun run check:sandbox-bundle
```

The service test runs the authored tools in two fresh Bun processes. It uses
Eve's in-process workflow host and starts an authenticated HTTP listener on
loopback backed by an in-memory libSQL database. It needs no remote credentials.
The bundle check verifies the provider, prepared artifacts and compiled
workflow registrations. It exercises both interpreter workers in an isolated
copy of the server output with an empty environment and a 200 MiB size limit.

For rollback, send new sessions to the last healthy deployment. Keep existing
sessions and pending workflows on their original deployment until they drain.
Older deployments using native sandboxes cannot resume durable workspaces.
Keep the forward database migration.

## Access and limits

Eve prepares seed files without a database connection and opens the workspace
on demand. A session owns its files. Anyone with read access to the same
session may see them. Treat attachments, command output and receipts as
session data.

Only Discord organizers or higher in the Purdue Hackers guild can use the
durable `bash` and `write_file` tools. Every steering participant must qualify
too. The workflow rechecks access when it runs. Eve's `read_file`, `glob` and
`grep` continue to work. Eve's `edit_file` is disabled because it cannot supply
the required digest and workflow identity.
To replace a file, read it, obtain its digest with `sha256sum` and pass it as
`expectedSha256` to `write_file`. Pass `missing` only when creating a file.

Each command starts in `/workspace` with a fresh environment. The virtual
shell supports jq, CPython on WebAssembly and QuickJS. It has no host mounts,
host processes, network transport or inherited secrets. Interactive input
and persistent background jobs are unsupported. The interpreter runs within
the agent process and provides no VM isolation. Treat timeouts as cooperative.
Files under `/workspace`, `/home` and `/tmp` persist. Commands cannot change
Eve's staged attachments or installed skills.

| Resource                     | Limit                                                |
| ---------------------------- | ---------------------------------------------------- |
| Command or environment       | 64 KiB each                                          |
| Command duration             | 10 seconds                                           |
| Commands and loop iterations | 5,000 each                                           |
| Combined stdout and stderr   | 256 KiB                                              |
| Path                         | 1,024 bytes                                          |
| File                         | 3 MiB                                                |
| Workspace                    | 1,024 entries, 4 MiB of file data, 6 MiB encoded     |
| Receipts per generation      | 512 calls or 16 MiB of encoded results               |
| Database                     | 128 active workspaces and 65,536 total scope records |

## Replay and recovery

Before execution Eve checkpoints the workspace generation and revision.
The second step computes privately. A single libSQL transaction compares
the revision, publishes the new snapshot and stores the result. A command
can exit nonzero after changing files. Check its output and inspect the
workspace before assuming a failed command left files untouched.

- **Lost response.** Retry the same step within its original workflow run.
  The receipt matches the session, turn, tool, call, run and input. It returns
  the original result even after later edits. A fresh tool call has its own
  identity and can append the same text again.
- **Ambiguous run, changed input or stale revision.** Inspect the latest files
  and the owning workflow before sending a new command. Check the expected
  digest again. A different workflow run cannot claim another run's receipt.
- **Storage unavailable.** Restore database access, then resume the same
  workflow. If no matching receipt can be confirmed, reconcile the files
  before deciding whether to repeat the operation.
- **Capacity reached.** End inactive sessions through Eve and confirm cleanup.
  No active workspace or receipt is evicted automatically. If the total scope
  limit approaches, plan a reviewed retention migration after draining the
  relevant sessions and checking for pending retries. Removing tombstones
  prematurely could allow a late start to recreate a closed workspace.

Closing or stopping a connection preserves files. Eve calls the provider when
a session completes, fails or expires. Cleanup clears the snapshot and deletes
the generation's receipts in one transaction, retaining a terminal marker.
An explicit sandbox deletion permits a new generation for the same session.
Cleanup carrying an older generation cannot remove its replacement. When Eve
has no recorded state it can supply only the session ID, so cleanup targets
the generation present at lookup. A session that never opened a workspace
leaves no record. There is no independent timer that collects orphaned rows.
