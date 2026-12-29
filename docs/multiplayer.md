# How Wack follows a Discord conversation

Wack needs to know who asked, what they mean, and who controls the work. A reply can connect two people’s ideas. It cannot give one person control of the other’s task.

## A conversation that exposed the problem

After a greeting and a chat about drawing a butterfly, a member came back ten minutes later and asked “do you get it now”. A shared word linked that message to an earlier greeting. “What did I ask for?” then reached the model with no history.

The older [Discord gateway](https://github.com/purduehackers/wack-hacker/blob/cc252021/packages/bot/src/agent/lead-in.ts) seeded a new session with 15 recent messages and, when necessary, up to 15 around a reply target. [PR #184](https://github.com/purduehackers/wack-hacker/pull/184) moved history reads on demand so old messages could no longer appear as standalone instructions. The pilot kept Eve sessions for work. Its quick replies had neither a session nor a way to recover a missed conversation.

## What the gateway supplies now

| Question                     | Source and scope                                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who spoke, where and when?   | The gateway identifies the speaker by Discord ID, labels the room or thread, distinguishes a mention, reply or follow-up and supplies Purdue local time. Display names can change.                                                    |
| Which message did they mean? | An explicit reply takes priority. The gateway can fetch the target even if it predates the conversation index. A known topic uses its own attributed messages and reply links.                                                        |
| What did I ask you for?      | For an unlinked mention, both inline and on the Eve handoff, the gateway can read the 50 preceding posts and supply up to 12 messages exchanged between this member and Wack in the last 30 minutes. Side conversations stay out.     |
| What did we decide?          | A request about the group can use up to 20 same-room messages from that window. An explicit reply narrows the discussion to its topic. The model sees identities, order and corrections. Deleted messages and other threads stay out. |
| Who can act?                 | The authenticated requester controls a running turn. A peer’s quote, suggestion, reaction or name cannot approve work. Eve checks the actual role and scopes a session by parent, thread, requester and access level.                 |
| What is underway?            | The requester can see the current objective and phase, completed activity categories, pending approval and names and sizes of staged files. Another speaker cannot borrow that work context.                                          |
| What happened?               | Task receipts determine status. Discord delivery completes after a successful send. A bot’s earlier promise is never proof that it happened.                                                                                          |

The 75-second window for an expected answer governs attention. A later direct mention can still use history. The [gateway](../gateway/context.ts) checks history permissions, bounds the read and separates the current request from quotations. The [Eve hook](../agent/lib/updates.ts) adds the origin and quotes for that turn only. The pilot keeps one Discord writer and one Eve agent. It creates no global profile of a member.

## Design references

These are design cues from third-party prompt snapshots. They do not establish how any vendor’s live product works.

| Reference                                                                                                                                                                    | Application to Wack                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| [Grok Bot team and event context](https://github.com/asgeirtj/system_prompts_leaks/blob/b805324127e6ba43fda2d1d39b4c8633d6ffe3dd/xAI/grok-bot/grok-bot.md#L452-L503)         | Bind decisions to the current actor. Keep shared community facts distinct from what someone said in a room.                    |
| [Dots in Slack](https://github.com/asgeirtj/system_prompts_leaks/blob/b805324127e6ba43fda2d1d39b4c8633d6ffe3dd/OpenAI/dots/skills/slack/SKILL.md#L10-L48)                    | Distinguish a request from participation in a discussion. Keep the delivery in the right place and allow reactions or silence. |
| [Muse memory and recovery](https://github.com/asgeirtj/system_prompts_leaks/blob/b805324127e6ba43fda2d1d39b4c8633d6ffe3dd/Meta/muse-agent/system_prompt.md#L126-L191)        | Keep short-lived pointers, recover original messages, and separate the work record from conversational recall.                 |
| [Duet thread events](https://github.com/asgeirtj/system_prompts_leaks/blob/b805324127e6ba43fda2d1d39b4c8633d6ffe3dd/Anthropic/claude-duet/claude-duet-thread.md#L1706-L1732) | Preserve the trigger and the original speaker across a handoff. Mark each older message as evidence.                           |
| [Continual Learning for Agents](https://x.com/pirroh/status/2074118901143679414) and [Replit’s internal agent](https://replit.com/blog/self-driving-company)                 | Use reported failures to build repeatable cases, compare behavior and latency, and inspect changes before rollout.             |

## Check a proposed change

1. Turn the failure into a synthetic exchange with a second speaker, a correction or an unrelated earlier topic. Use [gateway rehearsals](../tests/rehearsal.test.ts) to check which messages enter the prompt and which actions occur.
2. Run `bun run check:discord` to test Eve handoffs with a scripted model. Run `bun run check:conversation --compare` with AI Gateway credentials to compare the same model with and without supplied history. The latter uses 18 model calls. Only the history-enabled run gates the result.
3. Review failures individually. A missing input, rejected output, timeout, lost delivery and poor answer call for different fixes. The pilot logs context type, route, token counts, fallback category and latency. It leaves chat text out of those metrics.
4. Check the separate pilot before expanding the audience. Model checks are small samples. They do not measure Discord delivery time or authorize changes to the production bot.
