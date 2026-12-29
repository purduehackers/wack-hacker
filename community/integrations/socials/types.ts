import type { Result } from "better-result";
import type { z } from "zod";

import type { KnownError } from "../../../shared/core/errors.ts";
import type { socialPostSchema } from "./schemas.ts";

export type SocialPlatform = "blog" | "youtube" | "instagram";
export type SocialPost = z.output<typeof socialPostSchema>;
export type SocialResult<T = void> = Promise<Result<T, KnownError>>;

/** Adapters discover posts. The scheduler handles checkpoints, retries, and delivery. */
export interface SocialSource {
  readonly id: SocialPlatform;
  readonly account: string;
  readonly name: string;
  readonly profileUrl: string;
  /** Feeds can drop old entries. Paginated APIs can reach the requested boundary. */
  readonly history: "window" | "paginated";
  /** Return all available posts since this time, including the boundary. */
  readonly read: (since: Date) => SocialResult<readonly SocialPost[]>;
}

export type SocialFetch = (url: URL, init: RequestInit) => Promise<Response>;
