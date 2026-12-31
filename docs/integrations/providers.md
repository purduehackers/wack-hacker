# How integrations reach a provider

In an Eve call, `github__get_file_contents` belongs to a provider connection. `github_add_team_member` is a local domain adapter. Both can use the same GitHub App credentials. The caller's role, provider permissions and advertised schemas determine which [operations](catalog.md) are available.

## Discovery and execution

```mermaid
flowchart TD
    A[Root Discord session] --> S[Session capabilities and credentials]
    S --> C[Remote allowlist]
    S --> L[Local operation catalog]
    C --> M[Eve HTTP MCP connections]
    C --> P[Packaged Notion and Sentry MCP]
    C --> D[Discord media schemas]
    P --> T[Deferred integration tools]
    D --> T
    L --> T
    M --> V[Check operation facts and scope]
    T --> V
    V -->|Read| R[Invoke and project output]
    V -->|Reversible edit| B[Claim in SQL]
    V -->|Communication or shared change| Q[Review] --> B
    B --> W[Invoke provider]
    W --> E[Classify acknowledgement]
    E --> O[Return limited result to model]
    R --> O
```

1. [Connections](../../apps/agent/agent/connections/) supply transports and credentials. [The allowlist](../../apps/agent/agent/lib/providers/policy.ts) assigns an effect and optional admin scope to each remote method. The [catalog](../../apps/agent/agent/lib/providers/catalog.ts) assembles typed local operations and adds `create_phack_link` and `publish_media`. [Configuration](../../apps/agent/lib/connections.ts) checks domain credentials unless the operation overrides them.
2. [Eve MCP](../../apps/agent/agent/lib/providers/connection.ts) publishes an allowed method list. [Deferred tools](../../apps/agent/agent/tools/integrations.ts) include local SDK functions, [packaged stdio operations](../../apps/agent/agent/lib/providers/stdio.ts) and [Discord media wrappers](../../apps/agent/agent/lib/providers/discord.ts). Stdio caches schema definitions and launches an isolated command with the service's credential for each operation. [One-shot MCP clients](../../apps/agent/lib/mcp.ts) close in a finally block, use a six-second initialization timeout and disable retries.
3. [Authorization](../../apps/agent/agent/lib/providers/authorization.ts) rebuilds the requester, checks the effective operation including input-dependent risk, and evaluates live access. The HTTP connection also applies [provider scope](../../apps/agent/agent/lib/providers/scope.ts). Local adapters own their resource checks. A local read checks access again after invocation.
4. Edits use the dispatch claim directly. Other writes go through [review and dispatch](../agent/actions.md). After invocation, the adapter checks nested errors, acknowledgement shape and relevant IDs. [Redaction](../../apps/agent/agent/lib/providers/lib/policy/provider-redaction.ts) reduces returned data. [Reconciliation](../../apps/agent/agent/lib/providers/reconcile.ts) can recover a matching receipt from an interrupted turn without repeating the provider call.

## People, code and infrastructure

```mermaid
flowchart TD
    U[Request to onboard a person] --> I[Resolve existing membership or invitation]
    I --> P[Invite to organization or workspace]
    P --> S[Verify acceptance and provider identity]
    S --> G[GitHub team or repository]
    S --> L[Linear team]
    S --> T[Sentry team]
    S --> V[Vercel project]
    G --> C[Read back the specific assignment]
    L --> C
    T --> C
    V --> C
```

Treat workspace membership and subgroup assignment as separate operations. For example, an accepted Vercel invite request can still leave a user without project access. Resolve the actual user ID before adding the project membership. Each membership change requires a distinct second admin. Removing one assignment also leaves unrelated memberships intact.

| System                                                         | Request path and boundaries                                                                                                                                                                                                                                                                                                                             | Configuration                                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [GitHub](../../apps/agent/agent/connections/github.ts)         | GitHub App installation token for MCP repository, issue, pull request and Actions methods. Searches require one matching `org:` or `repo:` filter and reject OR. [Octokit adapters](../../apps/agent/agent/lib/providers/github/) manage organization invitations, collaborators and teams.                                                             | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_ORG` |
| [Linear](../../apps/agent/agent/connections/linear.ts)         | MCP owns issue, project and team operations. [SDK tools](../../apps/agent/agent/lib/providers/linear/) list, create or delete invites and suspend or restore users. An invitation and `linear__AddTeamMember` have distinct targets.                                                                                                                    | `LINEAR_API_KEY`                                                                      |
| [Sentry](../../apps/agent/agent/lib/providers/sentry/)         | Packaged MCP covers issues, alerts and project data. Its wrapper removes caller-supplied organization and URL overrides and injects the configured organization where supported. The API adapters handle platform membership, roles and teams.                                                                                                          | `SENTRY_API_TOKEN`, `SENTRY_ORG`                                                      |
| [Vercel](../../apps/agent/agent/connections/vercel.ts)         | Deployment, domain and log MCP methods normally require the Purdue Hackers team. Some account and documentation reads are exempt. Decryption is refused and [sensitive metadata is projected](../../apps/agent/agent/lib/providers/vercel/redaction.ts). [SDK adapters](../../apps/agent/agent/lib/providers/vercel/) separate team and project access. | `VERCEL_API_TOKEN`                                                                    |
| [Cloudflare](../../apps/agent/agent/connections/cloudflare.ts) | The execute adapter parses one strict JSON request expression. It restricts account email and zone paths, recognizes GET as read and DNS record mutation as admin-only. Other allowed execute writes use the destructive rule.                                                                                                                          | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`                                       |

## Content, communication and research

| System                                                         | What happens to the request                                                                                                                                                                                                                                                                                                                                                                                                             | Configuration                                                    |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| [Discord](../../apps/agent/agent/connections/discord.ts)       | Calendar and history have dedicated projections. Organizer MCP methods check guild and target ownership. Media-bearing event, role, sticker, emoji, webhook and guild operations use local schema wrappers. Announcements, topic changes and role assignments go through the [gateway writer](../agent/actions.md).                                                                                                                     | `DISCORD_BOT_TOKEN` and matching `DISCORD_BOT_CLIENT_ID`         |
| [Payload CMS](../../apps/agent/agent/connections/cms.ts)       | Member lookup supplies locked arguments for one published upcoming Hack Night. Organizers use the allowlist. Updates and deletes require an ID and forbid a bulk filter. Event or email send flags can make a change a blast. Updating an email without explicitly clearing a possible send flag also triggers that rule. [Media upload](../../apps/agent/agent/lib/providers/cms/upload_media.ts) uses a separate service-account API. | `CMS_MCP_URL`, `CMS_MCP_TOKEN`, separately `PAYLOAD_CMS_API_KEY` |
| [Buffer](../../apps/agent/agent/connections/buffer.ts)         | Checks the account against configured organizations before MCP operations. Post creation and editing use destructive review, deletion uses admin destructive review. Historical metric snapshots come from [the bot](../bot/socials.md).                                                                                                                                                                                                | `BUFFER_API_KEY`, `BUFFER_ORGANIZATION_IDS`                      |
| [Resend](../../apps/agent/agent/connections/resend.ts)         | Read email, domain, broadcast or contact records. Contact edits and draft creation need no card. Sending requires a draft review. Inspect the receipt stage before reporting delivery.                                                                                                                                                                                                                                                  | `RESEND_API_KEY`                                                 |
| [Hunter](../../apps/agent/agent/connections/hunter.ts)         | All four Hunter lookups use organization read access. Saving leads requires review.                                                                                                                                                                                                                                                                                                                                                     | `HUNTER_API_KEY`                                                 |
| [Notion](../../apps/agent/agent/lib/providers/stdio.ts)        | Packaged server supplies schemas. Only allowlisted API methods become deferred tools. Block deletion has stronger review than page editing.                                                                                                                                                                                                                                                                                             | `NOTION_TOKEN`                                                   |
| [Figma](../../apps/agent/agent/connections/figma.ts)           | Read allowlist includes design context, metadata, comments, libraries, FigJam and screenshots.                                                                                                                                                                                                                                                                                                                                          | `FIGMA_MCP_TOKEN`                                                |
| [Exa](../../apps/agent/agent/connections/exa.ts)               | Public web search and fetch validate arguments before sending them.                                                                                                                                                                                                                                                                                                                                                                     | `EXA_API_KEY`                                                    |
| [Alexandria](../../apps/agent/agent/connections/alexandria.ts) | Opt-in archive research. Discord verifies every surviving [history source](../agent/history.md).                                                                                                                                                                                                                                                                                                                                        | `ALEXANDRIA_ENABLED`, `ALEXANDRIA_MCP_TOKEN` and Discord         |
| Community services                                             | [Events](../bot/events.md), [Commit Overflow](../bot/commit-overflow.md), [badge submissions](../bot/badges.md) and [public media](../agent/files.md) use dedicated local adapters.                                                                                                                                                                                                                                                     | See each subsystem's configuration.                              |

## Short links

```mermaid
flowchart TD
    A[Approved HTTPS destination] --> B[Validate or derive slug]
    B --> C[Claim slug and optional automatic destination in Redis]
    C -->|Fresh claim and live grant| P[Create via phack client]
    C -->|Existing claim| V[Read original slug]
    P -->|Timeout| V
    P -->|Confirmed| R[Settle receipt]
    V -->|Same destination| R
    V -->|Unclear| U[Keep unverified]
    P -->|Taken| X{Automatic slug?}
    X -->|Attempts left| B
    X -->|Fixed or exhausted| F[Report conflict]
```

[create_phack_link](../../apps/agent/agent/lib/providers/phack.ts) requires `PHACK_TOKEN` and Redis. The target must be HTTPS without URL credentials. A fixed slug uses 2–64 alphanumeric characters with interior hyphens allowed and reserved routes excluded. Automatic slugs are eight characters, stable for the call, with at most five candidates on conflicts.

The [claim store](../../apps/agent/agent/lib/providers/links/phack-store.ts) keeps fingerprints and the selected slug. Only a fresh claim may issue a POST. [The writer](../../apps/agent/agent/lib/providers/links/phack-links.ts) renews access before dispatch. After a timeout [the client](../../apps/agent/agent/lib/providers/links/phack.ts) reads the same slug with a separate three-second deadline and compares the destination. A conflicting fixed slug is never overwritten. `PHACK_URL` overrides the API origin. The public link format remains `https://phack.rs/<slug>`.

## Adding a method

Choose a single owner. For an existing remote schema, add the exact method and risk to the allowlist. For a local operation, supply a validated input, access descriptor, credential requirements and executor, then register it in the catalog. Define target validation, what the reviewer will see, what proves success and which provider fields may reach the model. Exercise a denied actor, changed arguments, a lost acknowledgement and duplicate dispatch. [Parity tests](../../apps/agent/tests/parity.test.ts) check that the two inventories do not expose duplicate operations. [Link tests](../../apps/bot/tests/phack-recovery.test.ts) cover a lost create response.
