# Identity, access and disclosure

A service credential can expose more data than a member may access. Wack Hacker checks the requester, resource, effect and destination separately.

## From a speaker to a tool

```mermaid
flowchart TD
    D[Discord event and parent ID] --> I{In scope?}
    I -->|Yes| M[Refresh member, room and roles]
    M --> S[Build Discord session identity]
    S --> C[Intersect workflow and provider capabilities]
    C --> A{Matching actors and no steering?}
    A -->|Yes| T[Expose configured tools]
    T --> L[Recheck actor and provider target]
    L --> V{Verdex}
    V -->|Allow| R[Read and project evidence]
    V -->|Ask| B[Bind review to arguments]
    B --> F[Refresh actors and claim write]
    R --> O[Check evidence and destination]
    F --> O
    I -->|No| X[Stop]
    A -->|No| X
    V -->|Deny| X
```

1. [Channel IDs](../../packages/discord/ids.ts) determine deployment participation. The default is guild-wide. A public thread inherits its parent's scope. [Channel policy](../../apps/agent/lib/policy.ts) controls participation style and retention. The parser strips legacy `capabilities` entries. Naming a room “organizer” cannot grant a member team access.
2. The [gateway](../../apps/agent/gateway/discord.ts) derives the owner from the author and the organizer flag from organizer or admin roles. [discordAuth](../../apps/agent/lib/access.ts) supplies the Discord authenticator, user principal, guild, parent, destination and organizer flag. Display names and role labels are context only.
3. `capabilities` validates this shape and participation. `sessionCapability` additionally requires equal initiator and current user, parent, thread and organizer flag, no steering and a grant on both identities. Many tools exclude child and scheduled sessions independently.
4. [Membership checks](../../packages/discord/members.ts) fetch the bot identity, user, roles, parent and any thread. Effective access applies the guild base and administrator permission, then everyone, role and member overwrites. History checks also require the bot and user to see and read history. Unknown, pending or mismatched identities cannot prove access.
5. [Provider authorization](../../apps/agent/agent/lib/providers/authorization.ts) evaluates the actual arguments. It can refresh admin status when ordinary grants do not suffice. Review and execution repeat the checks against live actors. Credentials, a tool appearing in discovery and an earlier approval each answer different questions.

## Capability and decision tables

| Principal                  | Candidate capabilities before adapter checks                                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Member                     | `public.read`, `public.create`, `history.search`, `workspace.virtual`, `workspace.native` and `memory.propose`                      |
| Organizer or admin session | Member set plus `organization.read`, `organization.draft`, `organization.write` and `memory.review`                                 |
| Named routine              | Only `public.read` and `public.create` with both routine and occurrence IDs. Routine posting has a separate approved schedule path. |
| Malformed Discord identity | Empty member capability set                                                                                                         |

For example, a member can be eligible for disposable native execution while the [shared organizer computer](../agent/workspaces.md) also needs organizer access, storage and a configured disk. A memory proposal still depends on the room's memory mode.

[Verdex](../../apps/agent/lib/policy.ts) starts from denial. Members can address public and personal resources, organizers add team resources, admins add admin resources. A routine has a public grant and cannot authorize a provider write. Invalid targets always fail.

| Effective operation on an eligible target          | Actor requirement                 | Review                                                       |
| -------------------------------------------------- | --------------------------------- | ------------------------------------------------------------ |
| Read                                               | Grant for the resource            | None                                                         |
| Reversible edit                                    | Write grant for the resource      | None                                                         |
| Shared change or communication including bulk mail | Grant for the resource            | Requester                                                    |
| DNS mutation                                       | Admin                             | Requester                                                    |
| Destructive change                                 | Grant for the resource            | Different organizer, or different admin on an admin resource |
| Membership change                                  | Admin                             | Different admin                                              |
| Bulk data change                                   | Team, or admin on admin resources | Different organizer or admin as required by resource         |

An adapter can impose a narrower target or principal rule. `actionRisk` groups membership, destructive changes and bulk data changes under `high-impact`. DNS is admin-only but maps to ordinary write review. The persisted risk determines whether the approver must equal or differ from the requester. The adapter checks the required role for **each** actor.

## Who can see an answer

```mermaid
flowchart TD
    A[Requester] --> S[May read source?]
    S --> E[Verified evidence]
    E --> T[Turn and answer]
    T --> P[Refresh access and references]
    P --> D[Original destination]
    D --> U[Everyone who can read that room]
```

The normal Discord session path rechecks the **requester's** view and, for organizer context, their organizer or admin role. It does not enumerate the audience of a public channel. An organizer can ask in a public room and the answer can be visible to members there. Use a restricted destination for private material. Public-thread promotion preserves the parent audience. Review previews also appear in the destination.

The narrower `organizerAudience` helper in the shared Discord package checks an everyone-deny and allowed overwrites when the strict organizer mode is requested. Do not generalize it to every call. [currentAccess in the agent](../../apps/agent/lib/access.ts) requests role review with `organizer: false` at the shared layer. [Cross-channel history](../agent/history.md) separately checks originals. [Bot room exclusions](../bot/runtime.md) use `ORGANIZER_CHANNEL_IDS` and are independent of this policy.

## Debug a missing grant

Access depends on the parent scope, session principals, provider configuration, resource classification and target. A prompt can succeed while a write is unavailable because there is no SQL action store. A read can succeed and later be withheld after a role change or source edit. Use synthetic principals in [policy tests](../../apps/agent/tests/policy.test.ts), [access tests](../../apps/agent/tests/access.test.ts) and [disclosure traces](../../apps/agent/tests/machines/disclosure.test.ts).
