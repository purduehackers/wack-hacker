# Stopping a Discord turn

A [work card](work-cards.md) offers Stop to the original requester for one
active Eve turn. Earlier tool effects remain in place. A scheduled run and
its recurring schedule have separate lifetimes. Stopping a run leaves future
occurrences scheduled.

## Availability

Stop is available automatically on [routed deployments](../operations/session-affinity.md)
running the verified `eve-1.30.0` engine. The agent checks the installed package
version before offering controls. The bot requires an existing conversation binding
and dispatch pin with the same generation, session, deployment, project, runtime,
sandbox, and origin digest.

For a single deployment, set `current` and `legacy` in `AGENT_EXECUTION_TARGETS`
to the same immutable deployment ID and use `["session-affinity-v1"]` for its
capabilities. A bare `AGENT_URL` provides no proof of which deployment owns a
turn. Direct mode, legacy engines, and missing or disabled owners cannot serve Stop.

Before enabling another Eve version, run the installed-engine checks from
the repository root with `bun test packages/agents/scripts/tests/task-cancel-runtime.test.ts`.
The fixture exercises Eve's fixed session handle, active turn, and idle input
queue. A delayed Stop must leave later turns, independent background tasks,
and a later budget prompt alone. Matching controls must still interrupt
active work. Use a disposable loopback Redis instance for the integration
tests in `packages/shared/src/conversations/cancellation.test.ts` and
`packages/bot/src/agent/routed-stop.test.ts` by setting `REDIS_TEST_URL`.
Canary the new version with a held approval before wider rollout.

## Receipts and recovery

The bot refreshes Discord permissions and verifies the requester, channel,
message, and applied revision. Redis checks the active delivery, reset barrier,
input lease, and both execution bindings, then saves the first click under
`agent:task-control:<dispatchId>`. A concurrent input response can make a new
click busy. The requester can try the refreshed card after the input settles.

The bot sends the saved request to `POST /discord/cancel` with its bearer
credential and the pinned `x-wack-execution-generation`. The agent checks
the binding and saved command, reads the fixed session's turn and caller,
and checks the command again before calling `cancel({ turnId })`. Eve checks
the turn ID when it processes the request, including after a delayed delivery.

| Card status    | Evidence                                                               |
| -------------- | ---------------------------------------------------------------------- |
| Stop requested | Redis saved the original command.                                      |
| Stopping       | Eve accepted the request for delivery.                                 |
| Cancelled      | Eve reported a cancelled outcome for this turn through `turn.settled`. |

After a restart or transport failure the bot resumes pending requests from
`agent:cancel-ready`. It rotates through the index with two delivery slots
independent of rendering. An acknowledged retry returns the saved receipt.
A failure before acknowledgement can repeat delivery for the original turn.
The bot keeps approvals and the active delivery in place until settlement.
If the turn completes first, the result wins. The queue advances after the
bot publishes the terminal reply to Discord.
