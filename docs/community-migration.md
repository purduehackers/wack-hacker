# Moving the Discord application to the new daemons

The [feature comparison](feature-parity.md) distinguishes source compatibility from live access. Use one application per environment. Both daemons log in with its token, and only the conversation gateway connects to Eve.

## Before merging

1. Keep the production application ID, token, original Redis, Turso, Blob credentials and provider settings on `wack-hacker-v2`. Preserve `COMMIT_OVERFLOW_SECRET`. Do not copy the development channel list, routine destinations or test keys to production. The current Discord application must have Message Content enabled.
2. Back up Turso. Production already has the workspace changes in 0002. Apply outstanding [schema changes](../migrations/) in numerical order and verify the tables before startup. The native lifecycle column in 0007 must only be added once. Finish outstanding approvals and active Eve turns.
3. Record the previous production deployment. Keep the Vercel root at `packages/agents`. Its [deployment config](../packages/agents/vercel.ts) builds from the repository root. Keep GitHub production branch `main`, the Eve preset and the service binding for `EVE_SERVICE_URL`. Leave the old supervisor’s static `AGENT_URL` available for rollback.
4. Stop the old bot supervisor and drain its sandbox before giving the new deployment the production identity. Confirm no old Discord writer is active. The new community daemon shares keyed event and minute claims with the previous process, but unkeyed events still require a single owner.

## Environment compatibility

Configure production channel policy and routines for the intended production rooms. Confirm the organizer room and permitted cosmetic role IDs before enabling role changes. Select a distinct persistent organizer computer for production. Reuse the CMS service credential when the hosted CMS accepts it, or set its MCP URL and bearer token. Keep old sessions and audit tables on the previous deployment until their retention window closes.

## Commit Overflow

Confirm that Wack Hacker can read the [public forum](https://discord.com/channels/772576325897945119/1581759908079214844), grant the participant role and authenticate as a publisher. Compare site totals with acknowledged forum updates. Preserve privacy settings, delegated saves, notification choices and reminder receipts. A reader credential cannot take over publication.

## Release and rollback

Merge through GitHub. Verify the deployed commit, both daemon leases, the Eve binding and the registered guild commands. Check the next real forum update for a single acknowledgement, then check the next reminder and reconciliation. Check the first real ship for one thread and three reactions. For rollback, drain the new clients before promoting the prior deployment and restarting the original supervisor. Retain shared Redis receipts and the additive SQL migrations.
