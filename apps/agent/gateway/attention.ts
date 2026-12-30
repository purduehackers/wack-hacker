/** @fileoverview Only collect a speaker's fragments while their request is still unsent. */

import { control } from "./controls.ts";
import { social } from "./route.ts";

interface Signal {
  text: string;
  direct: boolean;
  reason?: "reference" | "expected" | "continuity" | "thread" | undefined;
  promoted: boolean;
  owner: boolean;
  control: boolean;
}

/** A reply to another person can supply evidence without inviting an answer. */
export function attention(input: Signal) {
  if (input.direct) return "answer";
  const text = input.text.trim();
  if (!text || /^(?:[>!/`]|<@|@everyone|@here)/iu.test(text)) return "ignore";
  const action = control(text);
  if (action === "protected") return "ignore";
  if (input.reason === "reference") return "observe";
  if (input.reason === "expected" && !input.control) return "answer";
  if (input.promoted && input.owner) {
    const response = social(text);
    if (input.control || response.kind === "react" || response.kind === "silent") return "answer";
  }
  if (input.reason === "continuity" || (input.reason === "thread" && action === "amend"))
    return "observe";
  return "ignore";
}

interface Fragment {
  source: string;
  channel: string;
  owner: string;
  branch?: string | undefined;
  direct: boolean;
  reference?: string | undefined;
}

interface Burst {
  first: Fragment;
  ids: string[];
  deadline: number;
  closes: number;
  done: (ids: string[]) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/** Unreferenced fragments may join exactly one conversation from this speaker. */
export class Bursts {
  readonly #open = new Set<Burst>();

  #matches(channel: string, owner: string, reference?: string, branch?: string) {
    const now = Date.now();
    return [...this.#open].filter(
      ({ first, ids, closes }) =>
        closes > now &&
        first.channel === channel &&
        first.owner === owner &&
        (!branch || first.branch === branch) &&
        (!reference || first.reference === reference || ids.includes(reference)),
    );
  }

  pending(channel: string, owner: string, reference?: string, branch?: string) {
    return this.#matches(channel, owner, reference, branch).length === 1;
  }

  #flush(burst: Burst, ids: string[]) {
    clearTimeout(burst.timer);
    this.#open.delete(burst);
    burst.done(ids);
  }

  cancel(channel: string, owner: string, reference?: string, branch?: string) {
    const [burst, second] = this.#matches(channel, owner, reference, branch);
    if (!burst || second) return false;
    this.#flush(burst, []);
    return true;
  }

  #schedule(burst: Burst, complete = false) {
    clearTimeout(burst.timer);
    const now = Date.now();
    burst.closes = Math.min(now + (complete ? 150 : 620), burst.deadline);
    const delay = burst.closes - now;
    if (burst.ids.length === 12 || delay <= 0) this.#flush(burst, burst.ids);
    else burst.timer = setTimeout(() => this.#flush(burst, burst.ids), delay);
  }

  async collect(input: Fragment, complete = false): Promise<string[]> {
    if ([...this.#open].some((open) => open.ids.includes(input.source))) return [];
    const [current, second] = this.#matches(
      input.channel,
      input.owner,
      input.reference,
      input.branch,
    );
    if (current && !second && !input.direct) {
      current.ids.push(input.source);
      this.#schedule(current);
      return [];
    }
    const { promise, resolve } = Promise.withResolvers<string[]>();
    const burst = {
      first: input,
      ids: [input.source],
      deadline: Date.now() + 2000,
      closes: 0,
      done: resolve,
    };
    this.#open.add(burst);
    this.#schedule(burst, complete);
    return promise;
  }
}
