/** @fileoverview Bind identity, media reads and optional refresh to one credential per poll. */
import { Result } from "better-result";
import { z } from "zod";

import { Forbidden, InvalidInput, RecoveryRequired } from "../../../../shared/core/errors.ts";
import { jsonCodec } from "../../../../shared/core/json.ts";
import { socialRequest } from "../http.ts";
import { socialPostSchema } from "../schemas.ts";
import type { SocialFetch, SocialPost, SocialResult, SocialSource } from "../types.ts";

export const instagramToken = z
  .string()
  .max(4096)
  .regex(/^[\w.~+/-]+=*$/u);
const identitySchema = z.object({ user_id: z.string(), username: z.string() });
const mediaSchema = z
  .object({
    id: z.string(),
    caption: z.string().optional(),
    permalink: z.url({ protocol: /^https$/u, hostname: /^www\.instagram\.com$/u }),
    timestamp: z
      .string()
      .transform((value) => value.replace(/([+-]\d{2})(\d{2})$/u, "$1:$2"))
      .pipe(z.iso.datetime({ offset: true })),
    media_type: z.enum(["IMAGE", "VIDEO", "CAROUSEL_ALBUM"]),
    media_url: z.url().optional(),
    thumbnail_url: z.url().optional(),
  })
  .transform((media): SocialPost => ({
    id: media.id,
    url: media.permalink,
    title: media.media_type === "VIDEO" ? "New Instagram video" : "New Instagram post",
    text: media.caption ?? "",
    publishedAt: media.timestamp,
    imageUrl: media.media_type === "VIDEO" ? media.thumbnail_url : media.media_url,
  }))
  .pipe(socialPostSchema);
const pageSchema = z.object({
  data: z.array(mediaSchema),
  paging: z
    .object({
      cursors: z.object({ after: z.string().optional() }).optional(),
      next: z.string().optional().transform(Boolean),
    })
    .optional(),
});
const refreshSchema = z.object({
  access_token: instagramToken,
  expires_in: z
    .int()
    .positive()
    .max(365 * 86_400),
});

function decode<S extends z.ZodType>(schema: S, raw: string): Result<z.output<S>, InvalidInput> {
  const parsed = jsonCodec(schema).safeParse(raw);
  if (!parsed.success)
    return Result.err(
      new InvalidInput({
        subject: "Instagram response",
        issues: ["unexpected response shape"],
      }),
    );
  return Result.ok(parsed.data);
}

export interface InstagramClientOptions {
  readonly accountId: string;
  readonly token: () => SocialResult<string>;
  readonly request?: SocialFetch | undefined;
}

/** The API requires a query credential for refresh. Keep the URL local and discard errors. */
async function rotate(token: string, request: SocialFetch | undefined) {
  const url = URL.parse("https://graph.instagram.com/refresh_access_token");
  if (!url)
    return Result.err(
      new InvalidInput({ subject: "Instagram refresh", issues: ["invalid endpoint"] }),
    );
  url.search = new URLSearchParams({
    grant_type: "ig_refresh_token",
    access_token: token,
  }).toString();
  const raw = await socialRequest("Instagram refresh", url, request);
  return Result.andThen(raw, (body) => decode(refreshSchema, body));
}

/** Verify @purduehackers before returning access to any account operation. */
export function createInstagramClient(
  options: InstagramClientOptions & { readonly allowRefresh?: boolean },
) {
  return Result.gen(async function* () {
    const token = instagramToken.safeParse(yield* Result.await(options.token()));
    if (!token.success || !/^\d{1,32}$/u.test(options.accountId))
      return Result.err(
        new InvalidInput({ subject: "Instagram", issues: ["invalid account ID or bearer token"] }),
      );
    const read = async <S extends z.ZodType>(
      path: string,
      params: URLSearchParams,
      schema: S,
    ): SocialResult<z.output<S>> => {
      const url = URL.parse(path, "https://graph.instagram.com");
      if (url?.origin !== "https://graph.instagram.com")
        return Result.err(
          new InvalidInput({ subject: "Instagram request", issues: ["invalid endpoint"] }),
        );
      url.search = params.toString();
      const raw = await socialRequest("instagram", url, options.request, {
        Authorization: `Bearer ${token.data}`,
      });
      return Result.andThen(raw, (body) => decode(schema, body));
    };
    const identity = yield* Result.await(
      read("/v26.0/me", new URLSearchParams({ fields: "user_id,username" }), identitySchema),
    );
    if (identity.user_id !== options.accountId || identity.username !== "purduehackers")
      return Result.err(
        new InvalidInput({
          subject: "Instagram identity",
          issues: ["expected @purduehackers and configured account ID"],
        }),
      );
    return Result.ok({
      page: async (after?: string) => {
        const params = new URLSearchParams({
          fields: "id,caption,permalink,timestamp,media_type,media_url,thumbnail_url",
          limit: "100",
        });
        if (after !== undefined) params.set("after", after);
        const page = await read(`/v26.0/${options.accountId}/media`, params, pageSchema);
        if (Result.isError(page)) return page;
        // Only the cursor may go back to Graph. Never forward an echoed token to Discord.
        const published = JSON.stringify(page.value);
        if (published.includes(token.data) || published.includes(encodeURIComponent(token.data)))
          return Result.err(
            new InvalidInput({ subject: "Instagram media", issues: ["unsafe credential echo"] }),
          );
        return page;
      },
      refresh: async () => {
        if (!z.literal(true).safeParse(options.allowRefresh).success)
          return Result.err(
            new Forbidden({
              subject: "Instagram",
              required: "token rotation",
              actual: "read-only",
            }),
          );
        return rotate(token.data, options.request);
      },
    });
  });
}

/** Verify the account and read complete pages until the previous polling window. */
export function createInstagramSource(options: InstagramClientOptions): SocialSource {
  return {
    id: "instagram",
    account: options.accountId,
    name: "Instagram",
    profileUrl: "https://www.instagram.com/purduehackers/",
    history: "paginated",
    read: (since) =>
      Result.gen(async function* () {
        const api = yield* Result.await(createInstagramClient(options));
        const posts: SocialPost[] = [];
        const cursors = new Set<string>();
        let after: string | undefined;
        for (let index = 0; index < 20; index++) {
          const page = yield* Result.await(api.page(after));
          posts.push(...page.data);
          // Instagram lists the newest media first. Include the complete boundary page.
          if (
            !page.paging?.next ||
            page.data.some((entry) => Date.parse(entry.publishedAt) < since.getTime())
          )
            return Result.ok(posts);
          after = page.paging.cursors?.after;
          if (after === undefined || cursors.has(after)) break;
          cursors.add(after);
        }
        return Result.err(
          new RecoveryRequired({
            operation: "Instagram pagination",
            detail: "could not reach previous polling window",
            remediation: "check the account and cursor before advancing its checkpoint",
          }),
        );
      }),
  };
}
