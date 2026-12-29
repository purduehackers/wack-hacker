/** @fileoverview This tool proposes a source-backed observation. Human approval is a separate action. */
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { recheckCapability, sessionCapability } from "../../shared/access.ts";
import { database } from "../../shared/database.ts";
import { memoryKind } from "../../shared/memory.ts";
import { subject, wireNull } from "../../shared/wire.ts";
import { capture } from "../lib/memory/capture.ts";

const tool = defineTool({
  description:
    "Propose a memory from the speaker's current message when it conveys a settled decision, a concrete fix that worked, a personal commitment, or an explicit request to remember. Judge meaning regardless of wording or casual tone. Exclude hypotheticals, jokes, guesses and third-party characterizations. Supply the kind. The application uses the speaker's exact text. This returns a candidate for review, never verified knowledge.",
  inputSchema: z.strictObject({ kind: memoryKind }),
  async execute({ kind }, { session, abortSignal }) {
    const unavailable = { status: "unavailable" } as const;
    const auth = session.auth.current;
    const data = session.turn.metadata;
    if (
      !auth ||
      session.parent ||
      session.schedule ||
      !sessionCapability(session.auth, "memory.propose")
    )
      return unavailable;
    const scope = subject.safeParse({
      source: data?.source,
      owner: auth.principalId,
      parent: auth.attributes.channelId,
      thread: auth.attributes.threadId,
      organizer: auth.attributes.organizer === "true",
    }).data;
    const note = z
      .object({ channel: subject.shape.thread, request: z.string().min(1).max(6000) })
      .safeParse(data).data;
    if (
      !scope ||
      !note ||
      !(await recheckCapability(auth, "memory.propose")) ||
      abortSignal.aborted
    )
      return unavailable;
    const ref = await capture(scope, {
      ...note,
      outcome: "Requested retention",
      proposedKind: kind,
    });
    return ref ? { status: "proposed", ...ref } : unavailable;
  },
});

export default defineDynamic(({ session }) =>
  !session.parent &&
  !session.schedule &&
  sessionCapability(session.auth, "memory.propose") &&
  database()
    ? tool
    : wireNull,
);
