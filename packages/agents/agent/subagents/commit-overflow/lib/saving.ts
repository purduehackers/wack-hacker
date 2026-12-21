import type { RequestedContext } from "./context.ts";
import {
  fetchMessage,
  fetchThread,
  isModerator,
  isOwnerPost,
  messageLink,
  ownerPosts,
  parseMessageRef,
  seasonThread,
  type Message,
  type Thread,
} from "./discord.ts";

/**
 * Finding and authorizing the post a save or unsave acts on.
 *
 * Only the thread owner or an organizer may change whether a post is
 * published, which is the same rule the bot applies to a human's 🟩. The
 * agent's own marker inherits that rule through the save grant.
 */

// Matches `dayOf` on commit.purduehackers.com: the season opens at midnight
// Eastern on Dec 21 and its last day ends at 6 am Eastern on Jan 12.
export const SEASON_OPENS = Date.parse("2026-12-21T00:00:00-05:00");
export const SEASON_CLOSES = Date.parse("2027-01-12T06:00:00-05:00");

export type PostTarget = { readonly thread: Thread; readonly message: Message };
type Failure = { readonly ok: false; readonly error: string };
const fail = (error: string): Failure => ({ ok: false, error });

const NO_THREAD = fail(
  "Pass a link to the post, or ask from inside the member's Commit Overflow project thread.",
);

/**
 * The linked post, or else the newest post in the conversation's thread that
 * `pick` chooses. The request message itself is never a candidate.
 */
export async function findTarget(
  c: RequestedContext,
  ref: string | undefined,
  pick: (posts: Message[]) => Message | undefined,
): Promise<PostTarget | Failure> {
  const { rest, signal, requester } = c;
  if (ref) {
    const parsed = parseMessageRef(ref, requester.channel);
    if (!parsed) return fail("That is not a Purdue Hackers Discord message link or message ID.");
    const thread = await fetchThread(rest, parsed.channel, signal);
    if (!thread || !seasonThread(thread)) {
      return fail("That message is not in a Commit Overflow project thread.");
    }
    const message = await fetchMessage(rest, thread.id, parsed.message, signal);
    if (!message) return fail("That message no longer exists or Wack Hacker cannot read it.");
    return { thread, message };
  }
  if (!requester.channel) return NO_THREAD;
  const thread = await fetchThread(rest, requester.channel, signal);
  if (!thread || !seasonThread(thread)) return NO_THREAD;
  const posts = await ownerPosts(rest, thread, signal, {
    limit: 100,
    exclude: requester.requestMessage,
  });
  const message = pick(posts);
  if (!message) return fail("No matching update in this thread's latest 100 messages.");
  return { thread, message };
}

/** Whether the requester may change this post, and whether Discord will allow it. */
export async function authorize(
  c: RequestedContext,
  { thread, message }: PostTarget,
): Promise<Failure | undefined> {
  if (thread.thread_metadata?.archived || thread.thread_metadata?.locked) {
    return fail("That thread is archived or locked, so its reactions cannot change.");
  }
  if (!isOwnerPost(thread, message)) {
    return fail(
      "Only the project owner's own updates can be published, not the thread's first post, replies from others or system messages.",
    );
  }
  const owner = message.author.id;
  if (c.requester.id !== owner && !(await isModerator(c.rest, c.requester.id, c.signal))) {
    return fail(
      "Only the project owner or an organizer can change whether this post is published.",
    );
  }
  if (await c.optedOut(owner)) {
    return fail("This member opted out, so Commit Overflow does not collect their posts.");
  }
  return undefined;
}

export function seasonNote(message: Message) {
  const posted = Date.parse(message.timestamp);
  if (posted < SEASON_OPENS) {
    return "Posted before the season opens at midnight ET on Dec 21. The site only counts updates from season days, so it will not get a ✅.";
  }
  if (posted >= SEASON_CLOSES) {
    return "Posted after the season ended at 6 am ET on Jan 12, so the site will not count it.";
  }
  return undefined;
}

export const targetLink = ({ thread, message }: PostTarget) => messageLink(thread.id, message.id);
