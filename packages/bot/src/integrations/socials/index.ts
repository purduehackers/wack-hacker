import { createBlogSource, createYouTubeSource } from "./sources/feed.ts";
import { createInstagramSource } from "./sources/instagram.ts";
import type { InstagramClientOptions } from "./sources/instagram.ts";
import type { SocialSource } from "./types.ts";

/** Give each source its own polling checkpoint and delivery queue. */
export function createSocialSources(instagram: InstagramClientOptions): readonly SocialSource[] {
  return [createYouTubeSource(), createBlogSource(), createInstagramSource(instagram)];
}
