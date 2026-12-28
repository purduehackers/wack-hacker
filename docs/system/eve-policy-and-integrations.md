# Eve, policy, and integrations

## Responsibilities

The Eve application turns a validated Discord delivery into reasoning and safe
side effects. It owns:

- the durable session addressed by the Discord continuation key;
- current delivery auth and channel state;
- root and delegated model execution;
- native subagent, skill, and tool discovery;
- policy evaluation at discovery, approval, and execution;
- provider readiness, validation, redaction, output projection, and audit;
- durable application-managed schedules;
- semantic desired state, never Discord REST materialization.

The custom channel in `agent/channels/discord.ts` is the only Discord session
entry/exit path. It has no discord.js dependency and cannot read the bot token.

## Eve primitives used directly

| Eve primitive            | Project use                                                                        |
| ------------------------ | ---------------------------------------------------------------------------------- |
| `defineAgent`            | Root agent and concrete delegated agents                                           |
| `defineChannel` + `POST` | Authenticated Discord message/interaction/reset routes and lifecycle events        |
| `defineDynamic`          | Resolves subagents, skills, tools and instructions before each ordinary model call |
| `defineSkill`            | Returns instructions that Eve can load through `eve__skill`                        |
| `defineTool`             | Declares input schemas, approval policies and inline executors                     |
| `disableTool`            | Disables the generic root-copy `agent` tool                                        |
| `defineSchedule`         | Once-per-minute durable schedule dispatch tick                                     |

## Framework tools

The root agent delegates to declared specialists. It disables Eve's generic
`agent` tool. The root and each specialist explicitly add `ask_question`, `glob`,
and `grep`. Eve supplies `eve__skill` when the session has skills to load.

The [workspace](../operations/durable-bash.md) stores files in Turso. The
authored `bash` and `write_file` workflows require organizer access from every
participant and check it again at execution. File replacement needs a matching
digest. The native `edit_file` tool is disabled. Eve provides `read_file`,
`glob`, `grep` and `web_fetch` outside the provider catalog.
The root's `web_search` is a project tool with its own authorization checks.

## Session and auth lifecycle

A bot delivery reaches `POST(WIRE_ROUTES.message)` in the custom channel. The
route uses the Discord continuation key as Eve `continuationToken` and calls
Eve's `send()`. For existing sessions Eve retains durable state/history while
refreshing `session.auth.current` from this delivery.

`authFor()` supplies:

- authenticator `discord`, principal type `user`, Discord principal ID;
- raw `memberRoles` plus a convenience resolved tier;
- channel/thread/guild targeting;
- source `chat` or `scheduled`;
- current message and dispatch IDs;
- optional schedule/occurrence IDs;
- optional original requester data for second-party execution.

`requirePrincipal()` is the one conversion to project policy. If raw roles are
present, it re-derives `public`, `organizer`, or `admin`; they override the
asserted tier. A valid asserted tier exists only as a fallback for non-Discord
adapters. The source is normalized to `chat` or `scheduled`. There is no
initiator/session-history authority fallback.

For an ordinary chat turn, “current” means the roles captured from the gateway
message's member cache at delivery. Discovery, approval, and execution repeatedly
rederive policy from that same `auth.current` snapshot; they do not fetch Discord
for every tool call. A mid-turn revocation can therefore race an unconfirmed
provider write. Targeted live refresh exists for HITL, reset, and scheduled
`agent` delivery; otherwise a new delivery supplies the next role snapshot.

```mermaid
flowchart LR
  Delivery[Current bot delivery] --> Auth[SessionAuthContext]
  Auth --> Principal[requirePrincipal]
  Principal --> Raw{raw memberRoles?}
  Raw -->|yes| Derive[roleFromMemberRoles]
  Raw -->|no| Fallback[validated asserted role or public]
  Derive --> Decision[PolicyPrincipal]
  Fallback --> Decision
```

## Native subagents and catalogs

Before each ordinary model call, the root rebuilds the subagent list from
`session.auth.current`. Commit Overflow is available to members. Saving and
unsaving a post require its owner or an organizer. Every other specialist
requires at least the organizer role. Tools and skills can further restrict
access.

The root uses [Alexandria](../../packages/agents/agent/lib/alexandria/alexandria.md)
directly for organizer history. The read-only archive tool and its nine skills
require the Organizers role in a live Purdue Hackers Discord chat. A scheduled
turn or a second-party approval cannot grant archive access. Configure the
Alexandria reader and set `ALEXANDRIA_WACK_TOKEN` on the agent and the reader.
Everyone who can read the destination can see the answer and its source links.

The [direct catalog](../../packages/agents/README.md#direct-provider-access)
also makes authorized provider tools and skills discoverable from the root.
Both paths use the same role and approval checks.

The migration baseline covers 14 specialists, 726 tools and 118 skills. Run
`bun run check:capabilities` in `packages/agents` for the current totals.

| Domain          | Tools | Skills |
| --------------- | ----: | -----: |
| Buffer          |    50 |     10 |
| Cloudflare      |    29 |      5 |
| CMS             |    54 |      6 |
| Commit Overflow |     6 |      2 |
| Discord         |    68 |     14 |
| Figma           |    33 |      7 |
| Finance         |    16 |      6 |
| GitHub          |   119 |     16 |
| Linear          |    64 |     16 |
| Notion          |    24 |      4 |
| Outreach        |    23 |      5 |
| Sentry          |    68 |     15 |
| Shopping        |     6 |      1 |
| Vercel          |   166 |     11 |

Each integration has the same intentional filesystem shape:

```text
subagents/<domain>/
├─ agent.ts                 # native delegated agent declaration
├─ skills/catalog.ts        # defineDynamic -> authorized defineSkill map
├─ tools/catalog.ts         # defineDynamic -> authorized inline defineTool map
├─ hooks/usage.ts           # thin Eve-discovered export
├─ hooks/audit.ts           # where the domain has audit behavior
└─ lib/
   ├─ registry.ts           # provider operations, access metadata, and skill policy
   ├─ tool_defs/<bundle>/   # one file per tool, bundled by the skill that lists it
   ├─ skill_defs/<name>.md  # skill prose, imported as text
   ├─ runtime.ts            # thin domain adapter bound to shared policy runtime
   └─ provider-specific SDK/HTTP modules
```

### Skill lifecycle

The `skills/catalog.ts` resolver checks the caller's role against the
specialist's minimum role and the skill's own requirements. Eve advertises
the resulting map and loads a selected skill through `eve__skill`.
Loading a skill adds instructions only. The tool resolver checks access
independently before each model call. Approval and execution check it again.

### Dynamic tools and replay

Eve rebuilds dynamic tools after a restart. The project keeps each
`defineTool` call inside its `defineDynamic` resolver so
`scripts/check-serialization-boundaries.ts` can check the approval request,
approval response and guarded execution callbacks directly. These callbacks
delegate to the domain runtime using the tool name and current session.

## Capability descriptors

Every project policy-governed subagent, skill, and core/domain tool is described
by project-owned, JSON-only data. Eve framework defaults and lifecycle utilities
are outside this descriptor set:

```text
kind: subagent | tool | skill
name: stable capability name
minRole: public | organizer | admin
risk: read | write | destructive
confirmation?: none | self | second-party
```

Default confirmation is `none` for read/write and `self` for destructive.
Integration tool registries usually default read tools to public and mutations to
organizer unless they specify stronger access.

## Policy evaluation

`decideCapability()` in `lib/policy/engine.ts` is the stable Verdex entry point.
It computes three independent outputs:

- `discover` — may the model see the capability? Role only;
- `execute` — do role, budget and available-confirmation constraints permit it?;
- `approve` — `none`, `self`, `second-party`, or fail-closed `deny`.

| Dimension              | Rule                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| Role                   | `admin >= organizer >= public`; insufficient role denies discovery and execution                   |
| Public budget          | Public callers execute while `used < 250,000` daily tokens; organizers/admins are not budget-gated |
| Budget outage          | The explicitly documented sole fail-open dimension; log and evaluate without budget state          |
| Chat confirmation      | Preserve effective `none`, `self`, or `second-party`                                               |
| Scheduled confirmation | Only effective `none` can execute; self/second-party return `execute=false`, `approve=deny`        |
| Engine/schema failure  | Typed `InvariantViolated`; fail closed                                                             |

Scheduled denial is essential: no person is present to answer a parked approval,
so silently converting confirmation to `none` would be an authorization bypass.

## Three enforcement points

### 1. Discovery

The tool resolvers call `visibleToolNames()` or the corresponding core policy
adapter against `session.auth.current`. A role downgrade removes capabilities
on the next model call. Provider credentials are checked at execution.

### 2. Approval

The request callback calls `approvalForTool()` to check the requesting user,
budget and effective policy, including the specialist's minimum role. A
confirmation request or refusal creates an audit entry. A second-party request
also writes a 15-minute Redis record tied to the originating session, call,
requester, provider, tool, risk and minimum approver role.

The response callback calls `approvalResponseForTool()` before Eve accepts a
decision. Self approval requires the original requester with sufficient current
permissions. Second-party approval requires a different authorized person,
the requester's refreshed roles, and a matching approval record.

### 3. Execution

`executeTool()` verifies the tool name, checks any approval again using
`ctx.approval.responder`, and re-evaluates policy. It checks provider
configuration and validates input before running the operation. The result
passes through the provider's projection and redaction logic and a plain-JSON
check. The original requester owns the action. Audit records identify the
approver in `decidedBy`.

### Discord approval controls

`applyInputRequests()` addresses self approvals to the authenticated recipient.
Only second-party approvals need a persisted policy. For delegated calls,
`origin.sessionId` and `origin.call.callId` identify the child's approval record.
The parent interaction ID routes the Discord answer back to Eve. A lookup
error or a mismatched requester or tool leaves the previous controls intact.
An absent or expired second-party record cannot authorize a provider action.

## Domain runtime

`createDomainRuntime()` centralizes the repeated policy spine while keeping
provider behavior explicit. A `DomainRuntimeAdapter` supplies:

- domain, label and service names;
- `DomainToolSpec` registry;
- configuration readiness by operation;
- provider failure mapping;
- audit-input and output projection;
- error sanitization.

A tool spec derives its execution contract from Eve's `ToolDefinition` and owns
only its Zod input, provider operation, description, risk/role/confirmation, and
optional audit reason. The shared runtime owns ordering; thin domain `runtime.ts`
files bind provider-specific functions without building another framework.

Provider failures map to:

- HTTP 429 -> `RateLimited`;
- known server/transport failures -> `Transient`;
- other provider failures -> `UpstreamError`;
- malformed input -> `InvalidInput` output;
- unexpected policy/framework state -> invariant/typed failure.

Malformed provider success data is never coerced to `{}`, `[]`, or partial
success.

The runtime is not a transaction manager for provider effects. Most write-risk
tools default to no confirmation, and ordinary provider mutations have no shared
idempotency receipt. Eve may reconstruct an interrupted step; if an upstream
write commits before the step result is checkpointed, replay can repeat the
mutation unless that provider/operation is independently idempotent. Audit is
not a commit fence.

### Provider adapters and credentials

| Domain   | Thin adapter / upstream authority                                                              |
| -------- | ---------------------------------------------------------------------------------------------- |
| CMS      | Payload HTTP/API key, including a separate service-account endpoint                            |
| Discord  | Strict authenticated semantic command back to the active bot generation                        |
| Figma    | Figma REST with personal token and fixed team                                                  |
| Finance  | HCB public API with configured organization slug                                               |
| GitHub   | Installation-scoped Octokit/GitHub App; public search where applicable; sealed Actions secrets |
| Linear   | Official SDK and app token                                                                     |
| Notion   | Official SDK and integration token                                                             |
| Outreach | Notion CRM plus Hunter and Cloudflare clients                                                  |
| Sentry   | `@sentry/api` plus explicit organization-scoped HTTP endpoints                                 |
| Shopping | SerpAPI product search plus the Turso global cart                                              |
| Vercel   | Official SDK/bearer and fixed Purdue Hackers team identity                                     |

These are application/service credentials, not per-Discord-user upstream OAuth.
The audit principal is project metadata around a shared provider identity. The
generic private authorization UI can display Eve connection challenges, but no
current provider catalog uses it for end-user credentials; `@vercel/connect` is
installed but has no authored import.

## Audit and redaction

`AuditStore` appends to Turso `action_audit`. Before hashing or previewing, generic
secret-named fields are redacted, objects/arrays are bounded, nesting is capped,
and previews are truncated. Records include time, user/role/source, delegate,
tool, risk, redacted input hash/preview, reason, decision, optional `decidedBy`,
and trace ID.

Audit availability is deliberately non-transactional with provider effects. An
audit failure is counted/logged but cannot cause a completed destructive API
call to be retried. Provider `call.requested` hooks write deterministic Requested rows for tool
calls. Confirmation-gated domain approval also writes a generated Requested row,
so one call can currently have two Requested records. A project-domain input
that fails Zod after policy may have only the hook's Requested row: the executor
returns the validation failure before writing Failed. GitHub, Sentry, and Vercel
project sensitive requested input, execution input, outputs and errors to
`{ redacted: true }` where required.

## Root tools

The root agent has project tools outside provider domains:

| Tool                   | Access/behavior                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `alexandria`           | Read-only archive search for members with the Organizers role in a live Purdue Hackers chat                                                      |
| `web_search`           | Public read; configured search provider; no confirmation                                                                                         |
| `resolve_organizer`    | Public read; Global Config-backed organizer lookup; no confirmation                                                                              |
| `create_phack_link`    | Organizer write; creates an optional or random eight-character slug through the phack.rs API without replacing an existing link; no confirmation |
| `list_audit_log`       | Admin read of durable audit; no confirmation                                                                                                     |
| `schedule_task`        | Organizer write with self approval and an execution-time role check                                                                              |
| `cancel_task`          | Organizer write with self approval, owner scoping and an execution-time role check                                                               |
| `list_scheduled_tasks` | Authenticated Discord owner only; returns at most 50 owner rows                                                                                  |
| `sleep`, `workflow`    | Eve lifecycle utilities; the generic root `agent` tool is explicitly disabled                                                                    |

Core configuredness is checked at visibility and execution. Domain configuredness
is deferred to execution to keep domain catalogs and skill evidence stable.

## Scheduling

### Mutation authorization

`approveScheduleMutation()` evaluates the organizer role and self-confirmation
policy. The executor calls `requireScheduleMutationOwner()` before creating or
cancelling a schedule. `requireScheduleOwner()` derives the Discord owner,
render destination and raw role IDs.

Listing requires only `requireScheduleOwner()`. The query includes
`WHERE owner_id = ?`, even for organizers.

### Storage model

A schedule is once or recurring, and action type is `agent` or `message`.
Model-authored `schedule_task` currently creates `agent` actions. Rows store:

- owner, Discord destination, description and prompt;
- creation-time raw role snapshot;
- once/recurring shape with cron and IANA timezone;
- status, stable occurrence anchor `next_run_at`, independent retry
  `available_at`;
- lease token/expiration, attempts, last error/dispatch, fire count, timestamps.

Strict Zod row schemas reject missing/extra columns, invalid enums, negative or
fractional counters, malformed role JSON, and inconsistent once/recurring
nullability. libSQL `NULL` becomes optional absence only after validation.

### Claim and dispatch

The Eve schedule in `schedules/dispatch.ts` runs once a minute:

```text
dispatchDue()
├─ scheduleStore.claimDue(now, limit=25, lease=2m)
├─ Promise.all(dispatchOne(job))
│  ├─ desiredFire(job)
│  ├─ resolveBotBaseUrl()
│  ├─ POST /internal/agent/scheduled (20s timeout)
│  └─ scheduleStore.complete(job) or fail(job)
└─ metrics/log event
```

One conditional `UPDATE ... RETURNING` claims due rows whose lease is absent or
expired. Settlement checks ID, active status, unchanged `next_run_at`, and exact
lease token. A stale dispatcher cannot advance or report a transition it did not
commit.

`occurrenceId` is the first 22 base64url characters of SHA-256 over task ID,
NUL, and the anchored `nextRunAt`; retries retain it. Successful recurring
settlement computes the next occurrence from the previous anchor, preserving
wall-clock behavior through DST instead of drifting from delivery time.

Failures retry after 1, 2, 4, and 8 minutes. Attempt five becomes terminal
`failed`. If failure settlement itself is unavailable, the lease expires and a
later minute tick recovers. The user-facing row stores only the stable message
`scheduled delivery failed`; detailed classification remains in traces/logs.

### Current-role refresh at fire time

For `agent` actions, the bot's scheduled adapter force-fetches the owner from
Discord. Fresh roles win. A departed user downgrades to public. Only narrowly
recognized transient Discord transport failures may use the creation snapshot,
with a visible warning; unknown/malformed failures deny. The resulting Eve
delivery is marked `source=scheduled`, so project-authored confirmation-requiring
tools fail closed (framework defaults remain outside that policy).

`message` actions take a different path: the bot posts their stored content
directly before any owner fetch, so they do not revalidate current membership or
role. Every row the model creates is `agent`; `message` remains a supported
storage contract that no current writer produces.

## Plain-JSON boundary

Eve tool/state outputs must be data, not JavaScript runtime objects.
`assertToolOutput()` / `guardToolExecution()` reject:

- class instances, `Date`, `Map`, `Set`, `Result`, `bigint`;
- undefined properties, sparse arrays and extra array properties;
- NaN, infinities and negative zero;
- cycles and non-plain prototypes.

The source invariant checker ensures every relevant `defineTool` executor and
`defineState` initializer is guarded, including nested async returns. Expected
errors cross as explicit `{ ok: false, error: { tag, message, ... } }` data.

## Validation surfaces

- `scripts/check-capabilities.ts` — cross-file invariants over the capability
  surface: a skill may not reference a tool the registry does not define, a
  registry tool must be reachable from the base set or some skill, names must be
  unique, and a subagent must declare both `agent.ts` and `instructions.md` (and
  both a skill catalog and a tool registry, or neither);
- `scripts/check-serialization-boundaries.ts` — inline guarded boundary syntax,
  including the count of integration catalogs that remain inline;
- `eve build` and `eve info` — compilation and discovery diagnostics.

The capability check also compares access requirements and registry paths
against `capabilities/migration-baseline.json`. Additions are allowed. Review
`bun run check:capabilities --json` before updating the baseline.

For a runtime check, load a skill twice, change the caller's role, and confirm
the same session no longer offers the restricted skill or its tools. Recheck
a pending approval after a worker restart.
