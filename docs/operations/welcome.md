# New member welcome

Wack Hacker sends a welcome DM to each new human member of Purdue Hackers after Discord screening. Rejoins, existing members and bots are skipped. If Discord blocks the DM, Wack records the outcome and leaves it there. No roles or commands are needed.

## Turn it on

1. Apply [migration 0003](../../packages/shared/migrations/0003_welcome.sql) through the [database workflow](database.md). Deploy the agent with the authenticated `POST /discord/welcome` route.
2. Enable **Server Members Intent** under **Bot → Privileged Gateway Intents** in the [Discord developer portal](https://discord.com/developers/applications). Discord can reject the whole connection if Wack requests this intent before Discord allows it.
3. Set `WELCOME_ENABLED=true` on the supervising agent and roll out the new bot image. For a standalone bot, set the variable on the bot process. The gateway requests both member and direct message events at login.
4. Check the next new member's delivery in Turso. To pause, set `WELCOME_ENABLED=false` and restart the bot. The default is off.

## What a member sees

1. **Welcome.** The first DM offers **Just Looking Around**, **Meet People**, **Hack Night** and **Work on a Project**.
2. **Personalize.** Each choice changes the interests question. Pick several interests, choose **Surprise Me** or answer in chat. A single message can supply both the reason for joining and interests.
3. **Show a project.** The member gets one project with a link to the maker's post and an image when available. The Hack Night route also includes the next published event or the calendar during breaks.
4. **Get involved.** **Get Event Emails** opens a form. The events site's `POST /api/weekly` endpoint sends a setup link. The member follows it, enables weekly recommendations, chooses interests and saves. The transcript records the action as `email`. **Skip for Now** and a successful request both advance to the same introduction prompt. A failed request leaves retry and skip available.
5. **Start a conversation.** **Introduce Yourself** opens [#introductions](https://discord.com/channels/772576325897945119/1182158612454449282). The member writes their own post. Wack suggests including their name, a personal detail, something they are making or want to try, and a question someone can answer. Once they post, Wack sends one follow-up when it finds a recent introduction with shared interests, favoring posts without a thread on ties. If no match is available, Wack edits the existing DM to point to the channel. A human response to the member's introduction updates the DM with the actual reply. After the member answers back, Wack suggests meeting in person at Hack Night.

If someone introduces themselves early, Wack remembers that and skips the redundant invitation after the email decision. After the match, further activity updates the existing DM quietly. Wack never posts on the member's behalf.

A free-text answer uses Wack's configured model with the last six welcome turns and the member's current choices. The model has no organizer tools. Wack supplies project and event links. Buttons work if the model is unavailable.

For each recommendation, Wack reads up to 100 recent posts in the relevant channel. Eligible #ship posts come from people, have a discussion thread, link or attachment, and valid explanation, and are under 90 days old. Interest matches rank first, followed by invitations to participate and recency. A Purdue Hackers project write-up fills in when no project matches. Introductions must be under 30 days old. Both lookups skip the new member's own posts. No refresh job is necessary.

Members can chat for seven days after joining. Typing `stop` or leaving the server ends the welcome conversation. Email preferences are managed separately. A welcome session has a random ID. Redis holds the active member mapping. Turso keeps the conversation and milestones after the mapping expires.

## Inspect the funnel

The primary metric is the share of new members who have a two-way exchange about their introduction within seven days. Compare `intro_conversation` to `joined`, then inspect where members dropped out. Each session contributes at most one row per milestone. The query groups by join date in UTC.

`sent` means Discord accepted the DM. `answered` records a member response and `recommended` records a suggestion delivered by Wack. `email_requested` means the events site accepted the request for a setup link. Only the events site knows whether the member saved their subscription. The project and email offer appear together. The milestones measure delivery. Discord does not report whether a member reads the DM or follows a link. An introduction can happen independently at any point.

```sql
SELECT date(j.at / 1000, 'unixepoch') AS join_day,
       count(*) FILTER (WHERE m.milestone = 'joined') AS joined,
       count(*) FILTER (WHERE m.milestone = 'screened') AS screened,
       count(*) FILTER (WHERE m.milestone = 'sent') AS sent,
       count(*) FILTER (WHERE m.milestone = 'blocked') AS blocked,
       count(*) FILTER (WHERE m.milestone = 'failed') AS failed,
       count(*) FILTER (WHERE m.milestone = 'answered') AS answered,
       count(*) FILTER (WHERE m.milestone = 'personalized') AS personalized,
       count(*) FILTER (WHERE m.milestone = 'recommended') AS recommended,
       count(*) FILTER (WHERE m.milestone = 'email_offered') AS email_offered,
       count(*) FILTER (WHERE m.milestone = 'email_opened') AS email_opened,
       count(*) FILTER (WHERE m.milestone = 'email_skipped') AS email_skipped,
       count(*) FILTER (WHERE m.milestone = 'email_requested') AS email_requested,
       count(*) FILTER (WHERE m.milestone = 'email_failed') AS email_failed,
       count(*) FILTER (WHERE m.milestone = 'intro_invited') AS intro_invited,
       count(*) FILTER (WHERE m.milestone = 'introduced') AS introduced,
       count(*) FILTER (WHERE m.milestone = 'peer_suggested') AS peer_suggested,
       count(*) FILTER (WHERE m.milestone = 'peer_contacted') AS peer_contacted,
       count(*) FILTER (WHERE m.milestone = 'intro_reply') AS intro_reply,
       count(*) FILTER (WHERE m.milestone = 'intro_conversation') AS intro_conversation,
       count(*) FILTER (WHERE m.milestone = 'posted') AS posted,
       count(*) FILTER (WHERE m.milestone = 'received_reply') AS received_reply,
       count(*) FILTER (WHERE m.milestone = 'returned') AS returned
FROM welcome_milestones j JOIN welcome_milestones m USING (session)
WHERE j.milestone = 'joined'
GROUP BY join_day ORDER BY join_day DESC;
```

`introduced` counts a top-level post in #introductions. `intro_reply` counts another human responding to that post inline or in its public thread. `intro_conversation` counts the original author writing back after the response. These measure participation, not the quality of the text.

Public activity counts independently of DM delivery. `posted` counts a public message. `received_reply` counts an explicit Discord reply or a response in the introduction thread. `returned` counts a public message on a later Indiana calendar day. Measurements stop seven days after joining or on departure. Compare cohorts after the full week has elapsed.

## Inspect a conversation

```sql
SELECT session, datetime(at / 1000, 'unixepoch') AS time_utc,
       via, input, output, choices
FROM welcome_turns
WHERE session = (SELECT session FROM welcome_turns ORDER BY at DESC LIMIT 1)
ORDER BY at;
```

Replace the subquery with a session ID to inspect a specific conversation. Each row keeps the member's text or selected values, Wack's response and the resulting goal, interests and stage. Activity updates appear as `activity` turns.

## Locate drop-offs

Compare the first goal across all joins. The unknown group includes people who chat without giving a goal. The counts below can overlap. Opening the form, then choosing to skip it, counts as an opened form without a request. A member who posts early bypasses the introduction invitation. A reply in a suggested person's thread counts as `peer_contacted`, separately from getting a reply to one's own introduction.

```sql
WITH members AS (
  SELECT session,
         max(CASE WHEN milestone = 'answered' THEN json_extract(choices, '$.goal') END) AS goal,
         max(milestone = 'sent') AS sent,
         max(milestone = 'answered') AS answered,
         max(milestone = 'email_offered') AS offered,
         max(milestone = 'email_opened') AS opened,
         max(milestone = 'email_requested') AS requested,
         max(milestone = 'email_skipped') AS skipped,
         max(milestone = 'intro_invited') AS invited,
         max(milestone = 'introduced') AS introduced,
         max(milestone = 'peer_suggested') AS suggested,
         max(milestone = 'peer_contacted') AS contacted,
         max(milestone = 'intro_reply') AS replied,
         max(milestone = 'intro_conversation') AS exchanged
  FROM welcome_milestones
  GROUP BY session HAVING max(milestone = 'joined') = 1
)
SELECT coalesce(goal, 'no answer') AS first_goal, count(*) AS joins,
       sum(sent AND NOT answered) AS unanswered_dm,
       sum(answered AND NOT offered) AS before_project,
       sum(offered AND NOT (requested OR skipped)) AS no_email_decision,
       sum(opened AND NOT requested) AS form_without_request,
       sum(requested) AS email_requests,
       sum(invited AND NOT introduced) AS invited_without_post,
       sum(suggested AND NOT contacted) AS suggested_without_contact,
       sum(introduced AND NOT replied) AS intro_without_reply,
       sum(replied AND NOT exchanged) AS reply_without_return,
       sum(exchanged) AS conversations
FROM members GROUP BY first_goal ORDER BY joins DESC;
```
