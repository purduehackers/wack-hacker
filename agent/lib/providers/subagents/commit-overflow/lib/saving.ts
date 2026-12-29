/** @fileoverview Check ownership before adding or removing an update marker. */
import { Result } from "better-result";

/**
 * @fileoverview Only a thread owner or an organizer may publish or remove a project update.
 * A save grant makes the bot apply that rule to the agent's own marker.
 */
import {
  grantSave,
  revokeSave,
  type GrantStore,
} from "../../../../../../shared/core/commit-overflow.ts";
import {
  Forbidden,
  InvalidInput,
  RecoveryRequired,
  Transient,
} from "../../../../../../shared/core/errors.ts";
import type { RequestedContext } from "./context.ts";
import {
  addMarker,
  fetchMessage,
  fetchThread,
  isModerator,
  isOwnerPost,
  ownerPosts,
  parseMessageRef,
  seasonThread,
  type Message,
  type Rest,
  type Thread,
} from "./discord.ts";

// Matches `dayOf` on commit.purduehackers.com: opening day includes every
// update posted before 6 am Eastern on Dec 22, and the last day ends at
// 6 am Eastern on Jan 12.
export const SEASON_CLOSES = Date.parse("2027-01-12T06:00:00-05:00");

export type PostTarget = { readonly thread: Thread; readonly message: Message };

function invalidPost(issue: string) {
  return new InvalidInput({ subject: "Commit Overflow post", issues: [issue] });
}

const NO_THREAD = invalidPost(
  "Pass a link to the post, or ask from inside the member's Commit Overflow project thread.",
);

/** Check the post, current roles and privacy settings before either reaction change. */
export function authorize(
  c: Pick<RequestedContext, "requester" | "signal" | "optedOut"> & { rest: Rest },
  { thread, message }: PostTarget,
) {
  return Result.gen(async function* () {
    if (thread.thread_metadata?.archived || thread.thread_metadata?.locked) {
      return Result.err(
        invalidPost("That thread is archived or locked, so its reactions cannot change."),
      );
    }
    if (!isOwnerPost(thread, message)) {
      return Result.err(
        invalidPost(
          "Only the project owner's own updates can be published, not the thread's first post, replies from others or system messages.",
        ),
      );
    }
    const owner = message.author.id;
    if (c.requester.id !== owner) {
      const moderator = yield* Result.await(isModerator(c.rest, c.requester.id, c.signal));
      if (!moderator)
        return Result.err(
          new Forbidden({
            subject: "Changing a Commit Overflow post",
            required: "project owner or organizer",
            actual: "member",
          }),
        );
    }
    const privateMember = yield* Result.await(c.optedOut(owner));
    if (privateMember)
      return Result.err(
        invalidPost("This member opted out, so Commit Overflow does not collect their posts."),
      );
    return Result.ok();
  });
}

/** Use the linked post or the newest matching update. Exclude the request itself. */
export function findTarget(
  c: RequestedContext,
  ref: string | undefined,
  pick: (posts: Message[]) => Message | undefined,
) {
  const { rest, signal, requester } = c;
  return Result.gen(async function* () {
    const parsed = ref ? yield* parseMessageRef(ref, requester.channel) : undefined;
    const channel = parsed?.channel ?? requester.channel;
    if (!channel) return Result.err(NO_THREAD);
    const thread = yield* Result.await(fetchThread(rest, channel, signal));
    if (!thread || !seasonThread(thread)) {
      return Result.err(
        parsed
          ? invalidPost("That message is not in a Commit Overflow project thread.")
          : NO_THREAD,
      );
    }
    const message = parsed
      ? yield* Result.await(fetchMessage(rest, thread.id, parsed.message, signal))
      : pick(
          yield* Result.await(
            ownerPosts(rest, thread, signal, {
              limit: 100,
              exclude: requester.requestMessage,
            }),
          ),
        );
    if (!message)
      return Result.err(
        invalidPost(
          parsed
            ? "That message no longer exists or Wack Hacker cannot read it."
            : "No matching update in this thread's latest 100 messages.",
        ),
      );
    const target = { thread, message };
    yield* Result.await(authorize(c, target));
    return Result.ok(target);
  });
}

/** Withdraw the grant before removing any reaction, even if Discord later refuses removal. */
export function withdrawGrant(redis: GrantStore, id: string) {
  return Result.tryPromise({
    try: () => revokeSave(redis, id),
    catch: () =>
      new RecoveryRequired({
        operation: "Revoke save grant",
        detail: "Redis unavailable",
        remediation: "Check the grant before changing reactions.",
      }),
  });
}

/** The bot may process the reaction immediately. Create the grant first and undo it if the reaction fails. */
export function saveMarker(
  redis: GrantStore,
  rest: Rest,
  by: string,
  { thread, message }: PostTarget,
) {
  return Result.gen(async function* () {
    yield* Result.await(
      Result.tryPromise({
        try: () =>
          grantSave(redis, message.id, {
            by,
            owner: message.author.id,
            thread: thread.id,
            at: Date.now(),
          }),
        catch: () => new Transient({ operation: "Create save grant", detail: "Redis unavailable" }),
      }),
    );
    const marked = await addMarker(rest, thread.id, message.id);
    if (Result.isError(marked)) {
      yield* Result.await(withdrawGrant(redis, message.id));
      return Result.err(marked.error);
    }
    return Result.ok();
  });
}

/** The site stops counting updates at 6 am Eastern on Jan 12. */
export function afterSeason(message: Message) {
  return Date.parse(message.timestamp) >= SEASON_CLOSES;
}
