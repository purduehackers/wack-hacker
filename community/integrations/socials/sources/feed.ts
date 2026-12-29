import { Result } from "better-result";
import Parser from "rss-parser";
import { z } from "zod";

import { InvalidInput } from "../../../../shared/core/errors.ts";
import { socialRequest } from "../http.ts";
import { socialPostSchema } from "../schemas.ts";
import type { SocialFetch, SocialPost, SocialSource } from "../types.ts";

interface FeedFields {
  readonly id?: string;
}
interface ItemFields {
  readonly media?: unknown;
}
const mediaSchema = z.object({
  "media:description": z.array(z.string()).optional(),
  "media:thumbnail": z.array(z.object({ $: z.object({ url: z.url() }) })).optional(),
});

interface FeedSourceOptions {
  readonly id: "blog" | "youtube";
  readonly name: string;
  readonly account: string;
  readonly profileUrl: string;
  readonly feedUrl: string;
}

function normalizeItem(
  item: Parser.Item & ItemFields,
  source: FeedSourceOptions,
): Result<SocialPost, InvalidInput> {
  const invalid = (issue: string) =>
    new InvalidInput({ subject: `${source.id} item`, issues: [issue] });
  const url = URL.parse(item.link ?? "");
  const allowedHost = source.id === "youtube" ? "www.youtube.com" : "blog.purduehackers.com";
  const published = Date.parse(item.isoDate ?? item.pubDate ?? "");
  if (url?.protocol !== "https:" || url.hostname !== allowedHost || !Number.isFinite(published)) {
    return Result.err(invalid("missing canonical URL or date"));
  }
  const id = source.id === "youtube" ? url.searchParams.get("v") : (item.guid ?? url.href);
  if (!id) return Result.err(invalid("missing stable ID"));
  const media = mediaSchema.safeParse(item.media);
  const imageUrl = media.success
    ? media.data["media:thumbnail"]?.[0]?.$.url
    : item.enclosure?.type?.startsWith("image/")
      ? item.enclosure.url
      : undefined;
  const post = socialPostSchema.safeParse({
    id,
    url: url.href,
    title: item.title ?? `New ${source.name} post`,
    text: media.success
      ? (media.data["media:description"]?.[0] ?? item.contentSnippet ?? "")
      : (item.contentSnippet ?? item.summary ?? ""),
    publishedAt: new Date(published).toISOString(),
    imageUrl,
  });
  if (!post.success) return Result.err(invalid("unexpected post format"));
  return Result.ok(post.data);
}

/** One maintained RSS/Atom parser for both feeds, with a bounded native transport. */
function createFeedSource(options: FeedSourceOptions, request?: SocialFetch): SocialSource {
  const parser = new Parser<FeedFields, ItemFields>({
    customFields: { feed: ["id"], item: [["media:group", "media"]] },
  });
  return {
    id: options.id,
    account: options.account,
    name: options.name,
    profileUrl: options.profileUrl,
    history: "window",
    read: () =>
      Result.gen(async function* () {
        const subject = `${options.id} feed`;
        const url = URL.parse(options.feedUrl);
        if (!url) return Result.err(new InvalidInput({ subject, issues: ["invalid feed URL"] }));
        const xml = yield* Result.await(socialRequest(options.id, url, request));
        const feed = yield* Result.await(
          Result.tryPromise({
            try: () => parser.parseString(xml),
            catch: () => new InvalidInput({ subject, issues: ["invalid RSS/Atom"] }),
          }),
        );
        // YouTube's Atom IDs currently omit the channel ID's leading "UC".
        const channelIds = new Set([
          `yt:channel:${options.account}`,
          `yt:channel:${options.account.slice(2)}`,
        ]);
        if (options.id === "youtube" && !channelIds.has(feed.id ?? "")) {
          return Result.err(
            new InvalidInput({
              subject: "YouTube feed",
              issues: ["unexpected channel identity"],
            }),
          );
        }
        if (feed.items.length === 0) {
          return Result.err(new InvalidInput({ subject, issues: ["unexpected empty feed"] }));
        }
        const posts: SocialPost[] = [];
        for (const item of feed.items) posts.push(yield* normalizeItem(item, options));
        return Result.ok(posts);
      }),
  };
}

/** Read the Purdue Hackers blog feed and reject links outside its host. */
export function createBlogSource(request?: SocialFetch): SocialSource {
  return createFeedSource(
    {
      id: "blog",
      name: "Blog",
      account: "blog.purduehackers.com",
      profileUrl: "https://blog.purduehackers.com/",
      feedUrl: "https://blog.purduehackers.com/rss.xml",
    },
    request,
  );
}

/** Accept only videos from the Purdue Hackers YouTube channel. */
export function createYouTubeSource(request?: SocialFetch): SocialSource {
  const account = "UCaiaDVdWSIhv0sIzdiA0l2w";
  return createFeedSource(
    {
      id: "youtube",
      name: "YouTube",
      account,
      profileUrl: "https://www.youtube.com/@PurdueHackers",
      feedUrl: `https://www.youtube.com/feeds/videos.xml?channel_id=${account}`,
    },
    request,
  );
}
