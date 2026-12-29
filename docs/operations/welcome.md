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
4. **Get involved.** **Get Event Emails** opens a form. The events site's `POST /api/weekly` endpoint sends a setup link. The member follows it, enables weekly recommendations, chooses interests and saves. The transcript records the action as `email`. **Skip to Introductions** and a successful request both advance to the same introduction prompt. A failed request leaves retry and skip available.
5. **Start a conversation.** **Introduce Yourself** opens [#introductions](https://discord.com/channels/772576325897945119/1182158612454449282). The member writes their own post. Wack suggests including their name, a personal detail, something they are making or want to try, and a question someone can answer. Once they post, Wack sends one follow-up when it finds a recent introduction with shared interests, favoring posts without a thread on ties. During quiet periods, Wack can instead link directly to a matching project discussion in #ship. Without either match, Wack edits the DM to point to the channel. A human response to the member's introduction updates the DM with the actual reply. After the member answers back, Wack suggests meeting in person at Hack Night.

If a member gets a project and goes quiet, Wack offers one more invitation to introduce themselves after 24 hours. The reminder runs every 15 minutes from 10 am through 7:45 pm Indiana time. New DM turns at the email or intro step move the reminder back a day. The queue drops reminders more than a day overdue. No reminder goes to a member who ignored the first questions, posted publicly, stopped the conversation, left the guild or passed the seven-day mark. A closed form leaves the original email controls available. Posting after this reminder moves the member straight to a conversation.

If someone introduces themselves before seeing a project, Wack remembers the post and skips the redundant invitation after the email decision. If they post during email setup, Wack goes straight to a conversation and still accepts the open form. After the match, further activity updates the existing DM quietly. Wack never posts on the member's behalf.

A free-text answer uses Wack's configured model with the last six welcome turns and the member's current choices. The model has no organizer tools. Wack supplies project and event links. Buttons work if the model is unavailable. After 30 free-text answers in one session, Wack stops calling the model and points to the buttons. If a turn fails, Wack asks the member to try again. A DM outside an active welcome gets at most one daily pointer to #introductions.

For each recommendation, Wack reads up to 100 recent posts in the relevant channel. Each gateway shares one fetch per channel for five minutes. Eligible #ship posts come from people, have a discussion thread, link or attachment, and valid explanation, and are under 90 days old. Interest matches rank first, followed by invitations to participate and recency. A Purdue Hackers project write-up fills in when no project matches. Introductions must be under 30 days old. Both lookups skip the new member's own posts. No refresh job is necessary.

Members can chat for seven days after joining. Typing `stop` or leaving the server ends the welcome conversation and deletes its transcript. Email preferences are managed separately. One session can request at most three setup links. A welcome session has a random ID. Redis holds the active member mapping. Turso keeps milestones indefinitely and conversation turns for 90 days. A daily job at 4 am Indiana time deletes older turns.

## Why these steps

- [Duolingo's onboarding experiments](https://review.firstround.com/the-tenets-of-a-b-testing-from-duolingos-master-growth-hacker/) found that letting people try a lesson first helped signup. Here the first payoff is seeing something another student made before being asked for an email.
- A [French Wikipedia field experiment](https://citizensandtech.org/2021/09/welcome-french-wikipedia/) detected no improvement in first edits from a welcome alone. A [Teahouse invitation experiment](https://opensym.org/blog/2020/01/22/evaluating-the-impact-of-the-wikipedia-teahouse-on-newcomer-socialization-and-retention/) found a retention benefit among people who had already started contributing. Wack follows a post with a concrete invitation to a conversation.
- [Pethig and colleagues](https://aisel.aisnet.org/misq/vol49/iss2/16/) found that prompting existing members to engage helped newcomers return. Routing new members toward introductions without threads gives them a chance to provide that first reply for one another.

These are hypotheses for Purdue Hackers. Track the member's actions and the community's response separately.

## Inspect the funnel

The primary metric is the share of new members who have a two-way exchange within seven days. Count each member once if they respond to a human reply on their introduction or receive a direct reply after starting a conversation in a suggested discussion. Divide by all eligible joins, including blocked DMs. Each session contributes at most one row per milestone. The query groups by join date in UTC.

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
       count(*) FILTER (WHERE m.milestone = 'intro_reminded') AS intro_reminded,
       count(*) FILTER (WHERE m.milestone = 'introduced') AS introduced,
       count(*) FILTER (WHERE m.milestone = 'peer_suggested') AS peer_suggested,
       count(*) FILTER (WHERE m.milestone = 'project_discussion') AS project_discussion,
       count(*) FILTER (WHERE m.milestone = 'peer_contacted') AS peer_contacted,
       count(*) FILTER (WHERE m.milestone = 'peer_replied') AS peer_replied,
       count(*) FILTER (WHERE m.milestone = 'intro_reply') AS intro_reply,
       count(*) FILTER (WHERE m.milestone = 'intro_conversation') AS intro_conversation,
       count(*) FILTER (WHERE m.milestone = 'posted') AS posted,
       count(*) FILTER (WHERE m.milestone = 'received_reply') AS received_reply,
       count(*) FILTER (WHERE m.milestone = 'week_two_post') AS week_two_post,
       count(*) FILTER (WHERE m.milestone = 'returned') AS returned
FROM welcome_milestones j JOIN welcome_milestones m USING (session)
WHERE j.milestone = 'joined'
GROUP BY join_day ORDER BY join_day DESC;
```

`introduced` counts a top-level post in #introductions. `intro_reply` counts another human responding to that post inline or in its public thread. `intro_conversation` counts the original author writing back after the response. A post in a recommended discussion counts as `peer_contacted`. Only a direct reply to that post from another person counts as `peer_replied`. These measure participation. Review the substance of conversations separately.

Public activity counts independently of DM delivery. `posted` counts a public message. `received_reply` counts an explicit Discord reply or a response in the introduction thread. `returned` counts a public message on a later Indiana calendar day. Only `week_two_post` extends past seven days. It counts a public message between 7 and 14 elapsed days from joining. Redis retains the cohort mapping during that time. Leaving ends tracking. This is a stricter measure than [Discord's return visits](https://discord.com/community/using-insights-to-improve-community-growth-engagement). Compare cohorts after the relevant window has elapsed.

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
         max(milestone = 'intro_conversation') AS exchanged,
         max(milestone = 'peer_replied') AS answered_contact,
         max(milestone = 'intro_reminded') AS reminded,
         max(milestone = 'week_two_post') AS retained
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
       sum(reminded AND introduced) AS introduced_after_reminder,
       sum(contacted AND NOT answered_contact) AS contact_without_direct_reply,
       sum(exchanged OR answered_contact) AS conversations,
       sum(retained) AS week_two_post
FROM members GROUP BY first_goal ORDER BY joins DESC;
```
