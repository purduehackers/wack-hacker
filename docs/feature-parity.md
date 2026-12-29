# Wack Hacker and Wack Devver feature comparison

The baseline is [main at c2fc2816](https://github.com/purduehackers/wack-hacker/tree/c2fc2816) and the guild commands Discord returned for Wack Hacker. The prior [Devver branch at 7ecf1b52](https://github.com/purduehackers/wack-hacker/tree/7ecf1b52) is the comparison point. The [machine-readable inventory](production-features.json) keeps both command trees, both root tool lists and every production provider operation. [The parity check](../tests/parity.test.ts) covers command shapes, onboarding, historical analytics and single ownership of actions. The original provider list and its mappings are historical. See the [handoff](community-migration.md) for deployment changes.

## Discord

| Wack Hacker                                                                       | Devver before this change                                                                   | Shared code now                                                                                                                        |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Six guild commands with autocomplete                                              | Seven commands. Two tighter Hack Night length limits and a synthetic Commit Overflow option | All 21 production command, subcommand and argument paths match. The community daemon registers changes at login. No synthetic commands |
| `/ping`, `/privacy`                                                               | Separate consent behavior by bot ID                                                         | Same commands and opt-out keys. Explicit consent is a deployment option                                                                |
| `/phack`                                                                          | Organizer test room                                                                         | Shared phack.rs writer, collision handling and verification after uncertain writes                                                     |
| `/hack-night start` and `reset`                                                   | Local rehearsal dashboard                                                                   | Real Vercel Global Config with the CMS event and Discord room                                                                          |
| `/image-drop`, upload and removal                                                 | Private rehearsal labels                                                                    | Published event and actual gallery batch                                                                                               |
| `/commit-overflow view` and `notifications`                                       | Separate reader and simulated publication                                                   | Real profile, admin view and reminder preference. Also avatar, progress, updates, save and unsave                                      |
| Forum join, edit, deletion, markers, role, receipts, reminders and reconciliation | No live forum owner                                                                         | [Forum bridge](../community/commit.ts) uses the original signer and Redis state. Production remains the sole publisher during overlap  |
| Ship and checkpoint validation, automatic thread, three reactions and celebration | Test prefixes in the project room                                                           | Real channels only. Gallery, deletion, video frames and dashboard embeds use the original services                                     |
| Moderation, praise, Bhee and GitHub previews                                      | Rehearsal destinations                                                                      | Guild defaults and current permissions. Discord still owns member onboarding                                                           |
| Event sync, RSVP, Friday photo thread and countdown, Sunday cleanup               | Private schedule targets                                                                    | Original Hack Night channel, ping role, CMS and calendar                                                                               |
| YouTube, blog, Instagram                                                          | Feeds pointed at the project room                                                           | Production feed queues and refreshed Instagram credential are reused                                                                   |
| Uploaded voice-note transcription                                                 | Missing                                                                                     | Original Groq transcription runs in the community bot with its API key. No voice chat                                                  |
| Agent feedback and ✅ completion                                                  | Missing                                                                                     | Feedback on indexed Eve replies. Only the owner or a current organizer can end the matching idle turn                                  |
| Onboarding                                                                        | Discord handles member joins                                                                | Role and access workflows stay in the community daemon. The experimental welcome campaign was outside the production baseline          |
| Badges were absent from the installed production commands                         | Separate workshop preview                                                                   | Additional integration. Workshop sign-in and publication remain unverified                                                             |

## Agent

[One Eve agent](../agent/agent.ts) discovers [native connections](../agent/connections/). GitHub, Vercel, Linear, Buffer, Cloudflare, the Purdue Hackers CMS, Discord, Exa, Hunter and Resend use their hosted servers. Notion and Sentry use the providers’ packaged MCPs with service credentials. Account permissions determine availability.

The [access map](../agent/lib/providers/policy.ts) and [approval policy](../agent/lib/providers/authorization.ts) use the operation and validated arguments. Editing an event with `send` set requires a second organizer. A saved event alone cannot confirm that email went out. The gateway scopes Discord history to the current channel or thread. Eve and the action record can recover a lost acknowledgement from the original call. An unknown result without provider evidence stays quarantined.

### Local operations

The [catalog](../agent/lib/providers/catalog.ts) retains 39 operations. Short links and public media use the same approval path. Custom deployment, DNS, repository administration, observability, social planning, generic design and productivity wrappers are retired. Use the provider MCP when it covers a workflow. HCB, shopping, Amazon search and custom outreach are retired. Existing account data stays in place.

| Provider        | Local | Scope                                                                                                                                                         |
| --------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub          |    12 | Organization invitations, team discovery and assignment, repository collaborators and pending invitations. The installed GitHub App MCP lacks team discovery. |
| Vercel          |     5 | Invite or remove a team member. List, add or remove project members. Team listing uses MCP.                                                                   |
| Linear          |     5 | Workspace invitations, suspension and reactivation. Team membership and roles use MCP.                                                                        |
| Sentry          |     8 | Organization membership and team assignment. Project member search and team discovery use MCP.                                                                |
| Buffer          |     1 | Read historical observations, export datasets and prepare chart rows.                                                                                         |
| Commit Overflow |     6 | Community and member data, publishing and withdrawal.                                                                                                         |
| CMS and Discord |     2 | Multipart image upload and role positioning. The gateway owns role grants, announcements and topics.                                                          |

Invites and team assignments are separate actions. Approval binds the target and requested role. A pending invitation proves only that an invitation was accepted for processing.

### Analytics and design

[Eve](../agent/schedules/buffer-snapshots.ts) reads the authorized Buffer account and published post metrics through the [official MCP](https://developers.buffer.com/guides/integrations/mcp.html) at 09:00 UTC. Each organization gets one observation per UTC day in the existing Turso table. A complete observation is immutable. Partial and failed collections can be retried. Historical charts use observation dates and cumulative readings. A missing reading stays missing.

The [Instagram Insights MCP](https://github.com/purduehackers/instagram-insights-mcp) remains separate. A future collector should retain the source, account, stable media ID, reporting window, observation time and original retention metrics.

[Figma](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/) requires an approved MCP client and OAuth grant. The read-only connection requires an eligible grant. No REST fallback is installed. [Paper Remote](https://paper.design/docs/mcp) needs an organizational OAuth connection and permission review before exposing any tools.

| Workflow                                    | Current behavior                                                                                                                                                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conversations and work                      | Inline Discord replies, typing, attributed history, independent Eve sessions, corrections, stop, status, questions, approval cards and receipts. Old active sessions must finish on their original deployment |
| Web search and Alexandria                   | Exa and native Alexandria MCP search with a dedicated token, verified Discord originals and delivery checks                                                                                                   |
| Bash, write, grep, glob and sleep           | Durable just-bash, file writing, pattern search through shell utilities and Eve sleep. Native execution and reviewed memory use their configured destinations                                                 |
| Commit Overflow avatars, short URLs, charts | Restored avatar editing and shared short-link writer. Charts and files arrive on the final Discord reply                                                                                                      |
| Public media URLs for social posts          | The separate publish_media action can publish a selected Discord attachment or previously stored artifact after approval. Both Blob stores must be connected                                                  |
| Scheduled prompts, list and cancellation    | One-time and recurring literal posts or approved prompts in configured organizer rooms. A scheduled prompt generates one message without private tools. Legacy delegation is retired                          |
| Audit history                               | Current-session receipts include integration writes. Legacy audit data stays in its original tables                                                                                                           |

## Evidence and limits

The signed Devver reader returned 60 projects, 346 updates and 275 builder-days. The production Discord scan found 59 readable starters and one deleted starter with no marked updates. The site still counted that empty project. The scan found five reminder opt-outs, 144 reminder receipts and one delegated save. No test post was published to the real forum.

The local upgrade used a schema-only copy of production Turso. It adopted the existing workspace layout and applied the other twelve migrations. Production data was untouched. The production signing key is not exportable through the development environment. The live signer, outbound writes and the transfer of the Discord connection still need a production handoff.
