# Moving the Discord application to the new daemons

The [feature comparison](feature-parity.md) distinguishes source compatibility from live access. Use one application per environment. Both daemons log in with its token, and only the conversation gateway connects to Eve.

## Before merging

1. Keep the production application ID, token, original Redis, Turso, Blob credentials and provider settings on `wack-hacker-v2`. Preserve `COMMIT_OVERFLOW_SECRET`. Do not copy the development channel list, routine destinations or test keys to production. The current Discord application must have Message Content enabled.
2. Back up Turso. Run `bun run migrate --remote <production-Turso-hostname>` from the branch in the production environment. Existing workspace receipts, Buffer tables and the cart are adopted. The migration checks the resulting schema. Confirm any outstanding approvals and active Eve turns have finished.
3. Record the previous production deployment. The Vercel project still builds from `packages/agents`. Change its Root Directory to the repository root for this release. Keep GitHub production branch `main`, the Eve preset and the service binding for `AGENT_URL`. Remove any stale static URL that would override that binding.
4. Stop the old bot supervisor and drain its sandbox before giving the new deployment the production identity. Confirm no old Discord writer is active. The new community daemon shares keyed event and minute claims with the previous process, but unkeyed events still require a single owner.

## Commit Overflow

Run `bun run check:commit-overflow --scan` while the old bot owns the [forum](https://discord.com/channels/772576325897945119/1581759908079214844). Run `bun run check:commit-overflow` with the production signer during handoff. The second check verifies publisher access and checks for a legacy owner. Neither command publishes anything. Preserve the member privacy sets, delegated saves, notification choices and reminder receipts. A reader credential cannot take over publication.

## Release and rollback

Merge through GitHub. Verify the deployed commit, both daemon leases, the Eve binding and the registered guild commands. Check the next real forum update for a single acknowledgement, then check the next reminder and reconciliation. Check the first real ship for one thread and three reactions. For rollback, drain the new clients before promoting the prior deployment and restarting the original supervisor. Retain shared Redis receipts and the additive SQL migrations.
