# Wack Hacker documentation

## What is Wack Hacker?

Wack Hacker is Purdue Hackers’ **Discord-native multiplayer AI agent**. We use it to manage events, debug software, publish announcements and onboard new organizers directly from Discord.

When a workshop changes rooms, we can ask Wack Hacker to find every place we advertised the old room, update the website and Discord event, and correct the post queued in Buffer. When a deploy breaks something, Wack Hacker can compare Sentry errors with Vercel deployments, look up the code on GitHub and open a Linear issue with the evidence.

Discord is where we give Wack Hacker the details, ask follow-up questions, review proposed edits and get the results. Even a message addressed to someone else can change the answer.

## What is a multiplayer agent?

A multiplayer agent works with several people in one conversation. Wack Hacker follows [who replied to whom](agent/multiplayer.md) and keeps track of who owns each request. That lets people contribute to each other’s work while keeping their own files, permissions and control over their tasks.

Here’s how two organizers could handle the room change in a Discord thread.

> **Maya**<br>
> @Wack Hacker Where are we still telling people to go to room 110 for Friday’s soldering workshop?
>
> **Wack Hacker**<br>
> The website, the Discord event and tomorrow’s Instagram post in Buffer all say 110.
>
> **Jules**, replying to Maya<br>
> Just got the room confirmation. We’re in 214.
>
> **Maya**, replying to Wack Hacker<br>
> Update all three with the room Jules confirmed. Keep the start time the same.
>
> **Jules**<br>
> @Wack Hacker Can you draft a sign for the door of the old room?

**Jules supplies the room number.** Wack Hacker can use that reply when Maya asks for the edits. Jules can talk directly to Maya without triggering an answer or changing any listings.

**Maya requests the changes.** The [website listing and Discord event](bot/events.md) are separate records. Wack Hacker shows each proposed edit on its own [approval card](agent/actions.md) in the thread. Maya can approve both event edits. Editing the scheduled Instagram post requires another organizer, so Jules can approve that one.

**Jules asks for a sign.** Wack Hacker can use the same conversation to draft “Soldering workshop moved to room 214.” That request belongs to Jules. Each organizer can correct or stop their own work. Everyone in the thread can see the posted results, while each person’s unpublished [workspace files](agent/workspaces.md) stay private.

## How does it work?

1. **Recognize the request.** A leading mention or a reply to Wack Hacker gets its attention. The Discord gateway uses reply links, speakers and recent messages to separate overlapping conversations. A reply between members can supply context without prompting Wack Hacker to speak.
2. **Choose where to work.** The gateway can answer a short question in place. For a task that needs tools, it starts a turn in Eve, the service that runs the agent. Longer work can move into a public thread so the rest of the channel can keep talking.
3. **Use the requester’s access.** Wack Hacker checks which sources and tools the requester can use. It can search messages, run code or call a service. If it needs more information, it can pause and ask the requester a question.
4. **Review changes.** For an action like editing a website event, Wack Hacker shows the proposed change in Discord before acting. Some actions need a second reviewer. Adding someone to a GitHub team, for example, requires two different admins.
5. **Return the result.** Wack Hacker checks access again before posting the answer and any files. It tracks the outcome of a service call separately from the Discord reply, so an interrupted reply can recover without repeating a confirmed change.

The community bot shares Wack Hacker’s Discord identity and runs independently of Eve. It handles slash commands, reactions, event subscriptions and scheduled jobs such as the Friday photo thread.

## What can Wack Hacker do?

| Activity             | Examples                                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Research             | Find the [Discord messages](agent/history.md) behind a decision, compare them with a Notion page or research a question on the web.                                               |
| Engineering          | Trace a Sentry error to a deployment, inspect a GitHub pull request and [file a Linear issue](integrations/catalog.md#linear) with links and reproduction steps.                  |
| Data and files       | [Run code](agent/workspaces.md) on an uploaded CSV and return a [chart and a cleaned copy](agent/files.md) to the thread.                                                         |
| Community projects   | Turn a post in `#ship` into a [gallery entry and discussion](bot/ships.md), save an update to [Commit Overflow](bot/commit-overflow.md) or submit [badge artwork](bot/badges.md). |
| Community automation | Transcribe voice messages, preview linked GitHub code, announce new videos and archive photos from Hack Night.                                                                    |
| Events and outreach  | Compare event listings, [schedule reminders](agent/schedules.md), open a photo drop and compare [social posts using Buffer metrics](bot/socials.md).                              |
| Access management    | Invite a new organizer to a workspace, add them to a GitHub team or assign a Vercel project role with [two admins’ approval](architecture/authorization.md).                      |

Available actions depend on the channel, the requester’s current roles and the services connected to Wack Hacker. A member can contribute to an organizer’s discussion without inheriting the organizer’s access.

## Architecture

| Topic                                                | Coverage                                                                                          |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [System map](architecture/overview.md)               | One Discord identity, three workloads, shared packages, external services and end-to-end examples |
| [Identity and access](architecture/authorization.md) | Parent scope, effective permissions, Verdex decisions, reviewers and destination visibility       |
| [State and recovery](architecture/storage.md)        | Redis keys, SQL tables, file stores, migrations and partial failures                              |

## Conversations and the agent

| Topic                                          | Coverage                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [Conversation intake](agent/multiplayer.md)    | Mentions, reply chains, multiple speakers, message bursts, branch selection and thread promotion |
| [Gateway delivery](agent/delivery.md)          | Writer handoff, saved phases, progress, Discord acknowledgements and retry windows               |
| [Eve sessions](agent/eve.md)                   | Ingress, event history, model context, controls and questions                                    |
| [Approvals and effects](agent/actions.md)      | Cards, consent, durable dispatch, Discord changes and provider reconciliation                    |
| [History and web research](agent/history.md)   | Discord, Alexandria, Exa and source revalidation                                                 |
| [Memory](agent/memory.md)                      | Capture, consolidation, human review, recall, revocation and expiry                              |
| [Schedules and initiative](agent/schedules.md) | Channel policy, reminders, commitments, event audits and budgets                                 |
| [Execution environments](agent/workspaces.md)  | Personal virtual filesystems, Linux runs and shared organizer computers                          |
| [Files, charts and media](agent/files.md)      | Uploads, datasets, chart generation, private attachments and explicit publication                |

## Community bot

| Topic                                     | Coverage                                                                                     |
| ----------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Runtime and clock](bot/runtime.md)       | Registration, commands, buttons, event routing, deduplication and scheduled jobs             |
| [New member welcome](bot/welcome.md)      | Welcome DMs, project discovery, event email setup, introductions and two-way conversations   |
| [Member features](bot/community.md)       | WACKY opt-in, cross-room moderation, door alerts, GitHub previews and voice transcription    |
| [Ships and checkpoints](bot/ships.md)     | Submission rules, discussion threads, reaction selection, Ships and dashboard mirrors        |
| [Commit Overflow](bot/commit-overflow.md) | Commands, project cards, publication grants, signed snapshots, reminders and avatars         |
| [Events and Hack Night](bot/events.md)    | CMS drafts, Discord calendar, RSVP links, dashboard, image drops, countdown and cleanup      |
| [Badge workshop](bot/badges.md)           | SVG submission, draft status, button validation and private workshop links                   |
| [Socials and metrics](bot/socials.md)     | YouTube, blog and Instagram polling, Discord crossposts, token rotation and Buffer snapshots |

## Integrations

| Topic                                                      | Coverage                                                                          |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [Provider directory](integrations/providers.md)            | Credentials, MCP discovery, local adapters, short links and adding a method       |
| [Membership and infrastructure](integrations/access.md)    | GitHub, Linear, Sentry, Vercel and Cloudflare workflows                           |
| [Publishing and communication](integrations/publishing.md) | Figma, Notion, Payload, Buffer, Hunter, Resend and Discord administration         |
| [Operation reference](integrations/catalog.md)             | Exact remote and local registry keys grouped by provider and declared access rule |

## Operations and verification

| Topic                                                      | Coverage                                                                           |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [Local development](operations/development.md)             | Offline checks, test Redis, credentials, environment variables and launch commands |
| [Deployment and troubleshooting](operations/deployment.md) | Vercel topology, image builds, readiness, shutdown and incident investigation      |
| [Agent verification](../apps/agent/verification/README.md) | Eleven finite models, implementation traces, fault cases and fairness              |
| [Bot verification](../apps/bot/verification/README.md)     | Two-client ownership, job claims, legacy overlap and Redis tests                   |
