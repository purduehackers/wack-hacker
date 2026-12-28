---
description: Vercel Sandbox lifecycle, shell commands, snapshots.
---

## When to use

Use when the user asks about Vercel Sandboxes — running ad-hoc commands in ephemeral environments, listing active sandboxes, or managing snapshots.

## Relevant tools

`list_sandboxes`, `get_sandbox`, `stop_sandbox`, `extend_sandbox_timeout`, `list_sandbox_commands`, `get_sandbox_command`, `get_sandbox_command_logs`, `kill_sandbox_command`, `list_sandbox_snapshots`, `get_sandbox_snapshot`, `delete_sandbox_snapshot`

## Instructions

<compute-cost>
- Sandboxes consume billable compute. `extend_sandbox_timeout` extends the clock; `stop_sandbox` stops the meter.
- Use the session id from `list_sandboxes` as `sandbox_id`. The `cursor` input takes `pagination.next` for sessions and snapshots.
- Pass the extra runtime in seconds to `extend_sandbox_timeout`.
- Poll `get_sandbox_command` before fetching output with `get_sandbox_command_logs`. Live streams can time out.
</compute-cost>

<scope>
- This subagent does NOT expose `run_sandbox_command`, file I/O, sandbox creation, or network policy writes — those have complex request shapes and should be driven from the CLI or dashboard.
</scope>

<snapshots>
- Snapshots capture sandbox state. Deleting one does not affect running sandboxes.
</snapshots>
