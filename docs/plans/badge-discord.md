# Badge submissions from Discord

In a Purdue Hackers badge thread, run `/badge badge:<svg> stamp?:<svg>`.
Each file can be up to 2 MiB. Choose **Review my artwork** in Wack's reply to
get a private link. Sign in with the Purdue Hackers ID linked to your Discord
account and confirm the artwork. After confirmation, a Badger or organizer
can choose **Open for production** on the same card.

Keep the link private. It expires in five minutes and works once. If it expires,
return to the original thread and request another. Never paste the link in the
thread or in a support ticket.

## What stays in each repository

[Wack #181](https://github.com/purduehackers/wack-hacker/pull/181) combined
submission, thread classification, stock controls and publication. Wack keeps
the explicit submission and a single status reply. Ordinary messages continue
through the normal Discord handlers. This removes the extra model, permanent
thread classification cache and second agent deployment.

[Badges #34](https://github.com/purduehackers/badges/pull/34) owns previews,
validation, materials, stock reservations, sheet layout and publication.
The combined companion patch includes that work and applies directly to
[Badges main at `5a40a96b`](https://github.com/purduehackers/badges/commit/5a40a96bd101a621f1c330c83c9ac37b812b1ba8).
It preserves the gallery and viewer metadata from #36 and adds authorized
draft access, revision checks, publication role checks and recovery for
interrupted reservations. Wack checks the Discord author or current reviewer
role when issuing the link. Badges looks up the Discord account through ID's
directory and checks the returned subject against the signed-in account.
The Badger's authorization lasts 15 minutes and covers one confirmed handoff.

## Enable the command

1. Configure Better Auth in Badges using a confidential Purdue Hackers ID
   client. Register `https://badges.purduehackers.com/api/auth/callback/purduehackers`
   for production and allow `openid profile email roles`. Grant both
   `directory:roles` and `directory:discord` under Directory access. A token
   with only the Discord scope gets a 403 when it reaches the directory.
   Keep ID credentials on the Badges server. Test sign-in and the return
   to the private draft before registering the command.
2. Set `BADGES_URL` to the HTTPS origin of `BADGES_PUBLIC_URL`. Configure the
   same dedicated `BADGES_API_SECRET` of at least 32 characters on both
   services. Keep it separate from both ingress secrets. Match
   `BADGES_CHANNEL_ID` on both sides, default `1418162647005790342`.
   The supervisor forwards these settings to the gateway.
3. Allow the gateway Redis user to run the delivery scripts, including
   `ZADD`, `ZRANGEBYSCORE` and `ZREM`. Check an isolated submission and
   restart the gateway with review pending. Exercise `POST /badges/submit`,
   `POST /badges/status` and `POST /badges/access`. Check that a different
   Discord account cannot request the author's link and that a second ID
   account cannot redeem a used link. Verify the reviewer role check separately.
4. Set the public GitHub repository variable `BADGES_URL` to that origin,
   with `BADGES_CHANNEL_ID` if the channel differs from the default. Run guild
   registration after the gateway is ready. The script checks `GET /badges/ready`
   for contract version 2, guild and channel. A failed check leaves existing
   commands intact. An absent URL omits the command on the next sync.
   The readiness check does not send the secret. Verify the authenticated
   endpoints separately and keep credentials until pending reviews finish.

## Recover a submission

The Discord interaction ID identifies a submission across retries. If a
response is lost, Wack checks the original source. It verifies the thread,
author and interaction of its saved reply before editing it. A deleted reply
does not trigger a replacement announcement.

The gateway checks up to ten due submissions per minute. It waits two minutes
between checks initially, fifteen minutes after an hour and two hours after
a day. Tracking ends after 30 days. For a stalled review, check the original
interaction in Badges and reconcile its current revision before changing
inventory or retrying publication.
