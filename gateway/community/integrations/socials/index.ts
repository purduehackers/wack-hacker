import { createBlogSource, createYouTubeSource } from "./sources/feed.ts";
import { createInstagramSource } from "./sources/instagram.ts";
import type { InstagramClientOptions } from "./sources/instagram.ts";
import type { SocialSource } from "./types.ts";

/** Give each source its own polling checkpoint and delivery queue. */
export function createSocialSources(instagram?: InstagramClientOptions): readonly SocialSource[] {
  const feeds = [createYouTubeSource(), createBlogSource()];
  if (instagram) feeds.push(createInstagramSource(instagram));
  return feeds;
}
