# Membership, projects and infrastructure

An email address may identify an invitation. A team assignment may require a user ID issued after acceptance. Wack Hacker has no transaction that onboards someone across services.

[Membership decisions](../architecture/authorization.md) require an admin requester and a different admin reviewer. Each call binds the provider, operation and arguments to an [action record](../agent/actions.md). A read before the change helps identify the target. A read afterward establishes effective membership. If a second step fails, preserve the first receipt.

## GitHub

```mermaid
flowchart TD
    A[GitHub App credentials] --> O[Octokit installation client]
    O --> T[Installation token for MCP]
    T --> M[Repository, issues, pull requests and Actions]
    M --> S[Check owner or search filter]
    S --> V[Classify operation and enforce review]
    O --> U[Local organization and repository adapters]
    U --> I[Resolve username and existing role]
    I --> C[Invite, update or remove membership]
    C --> R[Check returned state or invitation ID]
    R --> P[Verify team or repository assignment]
```

[The client](../../apps/agent/agent/lib/providers/github/client.ts) builds Octokit lazily using the app ID, private key and installation ID. [The connection](../../apps/agent/agent/connections/github.ts) asks for an installation token for MCP. Provider toolsets still pass through Wack Hacker's [method policy](catalog.md#github).

- **Repository work** uses [organization checks](../../apps/agent/agent/lib/providers/scope.ts). Explicit owner, organization and item owner must agree with `GITHUB_ORG`. Repository creation requires the organization. A search needs exactly one matching organization or repository filter and rejects OR. Projects require organization ownership. Project writes accept item additions, updates and deletions.
- **Changes** require review in Discord. The requester can approve opening a pull request. Merging it, deleting a file or triggering an Actions run requires a different organizer to click **Approve** on the [approval card](../agent/actions.md). A thumbs-up reaction alone cannot authorize a merge. The [receipt parser](../../apps/agent/agent/lib/providers/receipt.ts) can recognize an identified commit or content item inside the response.
- **Membership** uses [local adapters](../../apps/agent/agent/lib/providers/github/). `github_invite_org_member` can change an existing user's role. The default is member. `github_add_team_member` additionally needs the team slug and can assign member or maintainer. Both distinguish pending from active. Adding a repository collaborator can return an invitation ID or a successful empty response. Cancelling an invitation and removing an existing collaborator are different operations.

For a public code link in chat, the [community preview](../bot/community.md#public-github-code-previews) fetches anonymously. The GitHub App and these organizer permissions belong to the agent path.

## Linear

```mermaid
sequenceDiagram
    participant A as Admin
    participant E as Eve
    participant L as Linear SDK
    participant M as Linear MCP
    A->>E: Identify invitee and workspace role
    E->>L: Check invitations
    E->>L: Create approved organization invite
    L-->>E: Invite ID, matching email, role and expiry
    Note over E,M: Wait for an identifiable workspace user
    E->>M: Resolve user and team
    E->>M: AddTeamMember after separate review
    E->>M: ListTeamMembers to verify
```

[Workspace invitations](../../apps/agent/agent/lib/providers/linear/invite_user.ts) support admin, member and guest. The adapter checks success, the returned invitation and a case-insensitive email match. Record the invitation ID for a pending cancellation. [Suspension and restoration](../../apps/agent/agent/lib/providers/linear/) take an existing user ID. A team removal leaves the workspace account in place.

[Linear MCP](../../apps/agent/agent/connections/linear.ts) owns team membership and project work. Team additions, removals and role changes use membership review. Creating or editing an issue normally uses requester review. Deleting an issue uses destructive review. When diagnosing a missing action, look for the exact case-sensitive key in the [Linear index](catalog.md#linear).

## Sentry

```mermaid
flowchart TD
    E[Root organizer turn] --> I{Requested resource}
    I -->|Issues, alerts and traces| D[Discover packaged Sentry schemas]
    D --> F[Remove organization and URL overrides]
    F --> C[Inject configured organization where supported]
    C --> P[Start per-call MCP process]
    I -->|People and teams| S[Sentry API client]
    S --> O[Organization member by ID or email]
    O --> T[Team slug and role]
    P --> R[Project result or verify receipt]
    T --> R
```

[The packaged server](../../apps/agent/agent/lib/providers/stdio.ts) receives the Sentry token through its process environment. Wack Hacker strips caller-controlled organization, region, issue, replay and resource URL fields and supplies `SENTRY_ORG` to schemas that declare an organization slug. The cache holds definitions. A fresh transport runs each call.

[The membership client](../../apps/agent/agent/lib/providers/sentry/client.ts) addresses the configured organization on Sentry's API. [An invitation](../../apps/agent/agent/lib/providers/sentry/add_member_to_platform.ts) can include team roles. Check the returned member ID and pending flag. To change a team independently, use the organization member ID and team slug. Removing a team membership, changing an organization role and removing a platform account have distinct scopes. [The Sentry index](catalog.md#sentry) separates them from issue management.

## Vercel

```mermaid
flowchart TD
    E[Eve] --> A{Request type}
    A -->|Deployment, project or domain| M[Team-scoped MCP]
    M --> V[Reject mismatched slug and decrypt]
    V --> R[Read, requester review or higher review]
    R --> F[Project safe metadata]
    A -->|Membership| T[Team SDK]
    T --> I[Invite email and team role]
    I --> U[Verify member UID]
    U --> P[Project name or ID and project role]
    P --> L[Read project membership]
```

[Scope enforcement](../../apps/agent/agent/lib/providers/scope.ts) expects the [Purdue Hackers team](../../apps/agent/agent/lib/providers/vercel/constants.ts) for most methods. Documentation search, Git namespaces, listing teams and authenticated-user lookup are exceptions to the team ID requirement. The slug check and refusal of decrypt requests still apply. [Metadata serializers](../../apps/agent/agent/lib/providers/vercel/redaction.ts) select environment metadata, restrict Global Config token fields and redact embedded project secrets.

[The team invitation](../../apps/agent/agent/lib/providers/vercel/index.ts) checks the returned email and role. Its acknowledgement needs the UID. Project access requires a specific project and UID with a project role. Check [project membership](../../apps/agent/agent/lib/providers/vercel/list_project_members.ts) before reporting completion. Deleting a DNS record uses the admin DNS rule. Promotions and rollback requests have destructive review. These agent capabilities are separate from [deploying Wack Hacker itself](../operations/deployment.md).

## Cloudflare

```mermaid
flowchart TD
    X[cloudflare__execute] --> P[Parse one request expression as strict JSON]
    P --> C{Allowed account or zone path?}
    C -->|No| D[Deny]
    C -->|Yes| M{HTTP method}
    M -->|GET| R[Read]
    M -->|Mutation| Z{DNS records?}
    Z -->|Yes| A[Admin requester review]
    Z -->|No| H[Destructive review]
    A --> S[Verify provider success]
    H --> S
    S -->|Mail send| E[Check message ID and delivery evidence]
```

[The scope parser](../../apps/agent/agent/lib/providers/scope.ts) recognizes a single `cloudflare.request` inside the specified async expression. It parses the object as JSON without evaluating JavaScript locally. Only the declared method, path, optional body and query are accepted.

Explicit account selectors must match configuration. Account paths are limited to the configured account's email API. Listing zones and reading a zone root use GET. Zone subpaths are limited to DNS records, email and email security. Provider credentials determine which matching zones are reachable.

[Operation facts](../../apps/agent/agent/lib/providers/authorization.ts) refine the generic execute policy using the parsed method and path. An allowed GET is a read. DNS mutation requires an admin requester. Other permitted mutations use destructive review. A mail API success still needs [delivery evidence](publishing.md#email-and-broadcast-receipts).

Tests cover [access](../../apps/agent/tests/access.test.ts), [policy](../../apps/agent/tests/policy.test.ts) and [cross-provider parity](../../apps/agent/tests/parity.test.ts).
