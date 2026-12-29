import { Result } from "better-result";
import type { APIEmbed } from "discord-api-types/v10";

import { socialRequest } from "./http.ts";
import type { SocialFetch, SocialPlatform, SocialPost, SocialSource } from "./types.ts";

export const SOCIAL_BRAND_COLORS = {
  youtube: 0xff0033,
  blog: 0xf5c842,
  instagram: 0xff0069,
} as const satisfies Record<SocialPlatform, number>;

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** Keep at most 125 characters of complete words, then indicate omitted text. */
function captionPreview(text: string): string {
  const caption = text.trim();
  const characters = Array.from(caption);
  if (characters.length <= 125) return caption;
  let end = 125;
  if (!/\s/u.test(characters[end] ?? "")) {
    while (end > 0 && !/\s/u.test(characters[end - 1] ?? "")) end--;
  }
  return `${characters.slice(0, end).join("").trimEnd()}…`;
}

/** Resolve a blog preview only when delivery needs it, using the published article. */
export async function enrichSocialPost(
  source: SocialSource,
  post: SocialPost,
  request?: SocialFetch,
): Promise<SocialPost> {
  if (source.id !== "blog" || post.imageUrl !== undefined) return post;
  const url = URL.parse(post.url);
  if (url?.origin !== "https://blog.purduehackers.com") return post;
  // The feed includes a slash. The site's canonical article route omits it.
  url.pathname = url.pathname.replace(/\/$/u, "");
  const html = await socialRequest("blog preview", url, request);
  if (Result.isError(html)) return post;
  let imageUrl: string | undefined;
  const preview = await Result.tryPromise(() =>
    new HTMLRewriter()
      .on('meta[property="og:image"]', {
        element(element) {
          const content = element.getAttribute("content");
          const image = content ? URL.parse(content, url.href) : undefined;
          if (image?.protocol === "https:") imageUrl = image.href;
        },
      })
      .transform(new Response(html.value))
      .text(),
  );
  // A missing preview must not block a valid caption and source link.
  if (Result.isError(preview) || !imageUrl) return post;
  return { ...post, imageUrl };
}

/** Keep each platform's caption and image within Discord's embed limits. */
export function socialEmbed(source: SocialSource, post: SocialPost): APIEmbed {
  const title = source.id === "blog" ? post.title.toUpperCase() : post.title;
  const description = source.id === "blog" ? truncate(post.text, 3_800) : captionPreview(post.text);
  const embed: APIEmbed = {
    color: SOCIAL_BRAND_COLORS[source.id],
    author: { name: `Purdue Hackers · ${source.name}`, url: source.profileUrl },
    title: truncate(title, 256),
    url: post.url,
    timestamp: new Date(post.publishedAt).toISOString(),
    footer: { text: source.name },
  };
  if (description) embed.description = description;
  if (post.imageUrl !== undefined) embed.image = { url: post.imageUrl };
  return embed;
}
