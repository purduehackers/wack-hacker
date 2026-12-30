# New member welcome

The [community bot](../../apps/bot/welcome/index.ts) helps a newcomer start a conversation with another member. The first week starts when they join the Purdue Hackers Discord.

## Member experience

1. After Discord screening, Wack sends one DM. **Just Looking Around** goes straight to a recent build.
2. **Meet People**, **Hack Night** and **Work on a Project** ask about interests. Members can select several topics, pick **Surprise Me** or type a reply.
3. Wack forwards a public `#ship` post using Discord’s native snapshot. A separate message credits the maker and links to the original even if the forward fails. **Show another** cycles through available projects. The Hack Night path includes the next published event or the calendar.
4. **Introduce myself** opens the invitation. **Event emails** is optional. The private form requests a settings link from the events site. The member must enable weekly recommendations and save their preferences.
5. Wack suggests including a name, a personal detail, a project or interest, and a question. The member writes and posts their own introduction.
6. After the introduction, Wack points them to a recent introduction or project. It prefers unanswered introductions with a matching interest. A human reply on their post gets a direct link back to the discussion. A two-way exchange leads to a Hack Night invitation.

Only a first join starts the flow. Existing members, returning members, bots and other guilds are excluded. A blocked DM ends delivery. Typing `stop` or leaving the guild ends the session and deletes its saved turns. DMs outside the seven-day window receive at most one redirect per day.

## Operation

The bot handles DM interactions and [public participation](../../apps/bot/welcome/activity.ts) independently. The greeting, buttons, menus and email form use templates. Only free-text replies use a tool-free Ember call. The bot handles `stop` directly. The public project reader shares a five-minute cache of up to 100 posts per channel, considers the last 30 days and falls back to a project write-up.

Each session permits 30 model turns and three email requests, at least one minute apart. Form addresses go directly to the [events site](https://events.purduehackers.com/notifications). The bot records the outcome without the form address. A submitted form can finish after a member posts their introduction.

Turso holds the session and its milestones. Redis fences the current writer and deduplicates Discord events. The bot checks every 15 minutes from 11 am through 7:59 pm Indianapolis time. Members who saw a project, paused for a day and have yet to post publicly can receive one reminder. The final claim checks the session again. A lost acknowledgement after the claim consumes that reminder.

The daily 4 am job removes member mappings after 14 days and transcript turns after 90 days. Funnel counts remain. Keep the retention job running while data is in scope.

## Enable on the full-guild bot

1. Apply [0015_welcome.sql](../../migrations/0015_welcome.sql) to its Turso database. The [local migration check](../architecture/storage.md#check-migrations-locally) runs against an empty database.
2. Check **Server Members Intent** and **Message Content Intent** on the Discord application. Confirm access to public `#ship` and `#introductions`.
3. Set `WELCOME_ENABLED=true` for that bot and deploy through GitHub. The default is off. On a channel-scoped installation such as Devver, this enables replies to existing welcome sessions and data retention only. Server joins, public participation tracking and reminders stay off.
4. Verify bot login and check the first eligible join. To stop new welcome DMs, set the flag to `false` and redeploy. This also stops the welcome jobs. Purge any retained turns when retiring the feature.

Run `bun test apps/bot/tests/welcome.test.ts apps/bot/verification` with [disposable Redis](../operations/development.md#run-the-suite-without-provider-credentials) to exercise Discord listeners and delivery claims without contacting members.

## Measure participation

Use a completed two-week cohort for comparable outcomes. Each session contributes at most once per column. An exchange means the member responded to a human on their introduction or received a direct reply in a suggested discussion. An email request does not establish a subscription.

```sql
SELECT coalesce(goal, 'no choice') AS entry,
       count(*) AS joined,
       count(sent) AS welcomed,
       count(project) AS shown_project,
       count(email_requested) AS setup_requested,
       count(intro) AS introduced,
       count(reply) AS received_intro_reply,
       count(conversation) AS two_way_week_one,
       round(100.0 * count(conversation) / count(*), 1) AS conversation_percent,
       count(week_two) AS posted_week_two
FROM welcome_sessions
WHERE bot = :application_id
  AND joined <= (unixepoch() - 14 * 86400) * 1000
GROUP BY entry
```
