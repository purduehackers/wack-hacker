# `commit-overflow`

Commit Overflow, Purdue Hackers' winter build season, from inside Discord.

The reads come from commit.purduehackers.com through the same signed endpoint
the bot syncs threads to, so they show exactly what the site shows. Saving
reacts 🟩 as Wack Hacker. The bot accepts that reaction only for a post whose
owner, or an organizer, asked for it, and the bot's ✅ still decides when a post
is live.

It does not own the `/commit-overflow` slash command, thread syncing, or the
profile picture generator. The bot owns the first two, and the root agent's
`commit_overflow_pfp` tool owns the last.

<!-- generated: do not edit below this line -->

## Surface

**6 tools** across **2 skills**, plus 3 always-available.

## Skills

| Skill                                | Role   | Tools | Description                                                                           |
| ------------------------------------ | ------ | ----: | ------------------------------------------------------------------------------------- |
| [`saving`](lib/skill_defs/saving.md) | public |     2 | Publish or withdraw a member's Commit Overflow update by reacting 🟩 on their behalf. |
| [`cards`](lib/skill_defs/cards.md)   | public |     1 | Draw a member's Commit Overflow progress card as an image attached to the reply.      |

## Always available

Reachable without loading a skill.

| Tool                     | Risk | Role   | What it does                                                                                                           |
| ------------------------ | ---- | ------ | ---------------------------------------------------------------------------------------------------------------------- |
| `get_community_progress` | read | public | Community-wide Commit Overflow progress: projects, builder-days toward the shared goal, total updates, badges earned … |
| `get_project`            | read | public | Look up a member's Commit Overflow project: title, description, links, badge progress, streaks, the season days they … |
| `list_updates`           | read | public | List a member's latest posts in their Commit Overflow project thread, newest first, with links and whether each is ma… |

## `saving`

Publish or withdraw a member's Commit Overflow update by reacting 🟩 on their behalf.

| Tool          | Risk  | Role   | What it does                                                                                                           |
| ------------- | ----- | ------ | ---------------------------------------------------------------------------------------------------------------------- |
| `save_post`   | write | public | Publish a Commit Overflow update to the site by reacting 🟩 as Wack Hacker on the owner's behalf, then wait briefly f… |
| `unsave_post` | write | public | Take a Commit Overflow update off the site by removing every 🟩 on it: Wack Hacker's own and, where Discord allows, o… |

## `cards`

Draw a member's Commit Overflow progress card as an image attached to the reply.

| Tool                  | Risk | Role   | What it does                                                                                                           |
| --------------------- | ---- | ------ | ---------------------------------------------------------------------------------------------------------------------- |
| `render_project_card` | read | public | Draw a member's Commit Overflow card as a PNG attached to the reply: avatar, project title and description, one green… |
