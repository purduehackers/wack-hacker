/** @fileoverview Only anonymous readers can supply GitHub code for a Discord preview. */
import { Result } from "better-result";
import type { APIEmbed } from "discord.js";
import { z } from "zod";

import { InvalidInput, messageOf, Transient, UpstreamError } from "../../shared/core/errors.ts";
import { jsonCodec } from "../../shared/core/json.ts";
import { sliceText } from "../../shared/core/text.ts";

const MAX_PREVIEWS = 3;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LINES = 30;
const MAX_CODE_CHARS = 1_400;
const MAX_EMBED_CHARS = 6_000 / MAX_PREVIEWS;
const REQUEST_TIMEOUT_MS = 5_000;
const RAW_MEDIA_TYPE = "application/vnd.github.raw+json";
const MAX_CACHED_FILES = 32;
const MAX_CACHED_CHARS = 2 * 1024 * 1024; // At most 4 MiB of UTF-16 source.

const publicRepository = jsonCodec(
  z.object({ private: z.literal(false), visibility: z.literal("public") }),
);

export interface GitHubCodeLink {
  readonly url: string;
  readonly repository: string;
  /** Ref and path stay together because branch names can contain slashes. */
  readonly blobPath: string;
  readonly startLine: number;
  readonly endLine: number;
}

function safeBlobPath(path: string): boolean {
  const decoded = Result.try(() => decodeURIComponent(path));
  if (Result.isError(decoded)) return false;
  if (/\\|%(?:2f|5c|25)/iu.test(path) || /[\p{Cc}\p{Cf}\\]/u.test(decoded.value)) return false;
  return decoded.value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function validLineRange(start: number, end: number): boolean {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start;
}

/** Ignore code spans and links where the author explicitly suppressed the preview. */
export function findGitHubCodeLinks(content: string): GitHubCodeLink[] {
  const visible = content.replace(/(`+)[\s\S]*?\1|<https?:\/\/[^>]+>/gi, " ");
  const unique = new Map<string, GitHubCodeLink>();
  for (const match of visible.matchAll(/https?:\/\/[^\s<>`]+/gi)) {
    const raw = match[0].replace(/[)\].,;!]+$/, "");
    const original = /^https:\/\/github\.com(\/[^?#]+)(?:\?plain=1)?#/iu.exec(raw)?.[1];
    // URL parsing normalizes traversal segments and backslashes. Validate the original path first.
    if (!original || !safeBlobPath(original.slice(1))) continue;
    const url = URL.parse(raw);
    if (url?.origin !== "https://github.com") continue;

    const path = /^\/([\w-]{1,39})\/([\w.-]{1,100})\/blob\/(.+)$/.exec(url.pathname);
    const range = /^#L(\d+)(?:-L(\d+))?$/.exec(url.hash);
    const [, owner, repo, blobPath] = path ?? [];
    if (!owner || !repo || !blobPath || !range) continue;
    if (repo === "." || repo === ".." || !blobPath.includes("/")) continue;

    const startLine = Number(range[1]);
    const endLine = Number(range[2] ?? range[1]);
    if (!validLineRange(startLine, endLine)) continue;

    const repository = `${owner}/${repo}`;
    const anchor = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
    const canonical = `https://github.com/${repository}/blob/${blobPath}#${anchor}`;
    unique.set(canonical, {
      url: canonical,
      repository,
      blobPath,
      startLine,
      endLine,
    });
    if (unique.size === MAX_PREVIEWS) break;
  }
  return [...unique.values()];
}

function invalidPreview(issue: string) {
  return new InvalidInput({ subject: "GitHub code preview", issues: [issue] });
}

/** Count actual bytes because Content-Length can omit the cost of decompression. */
async function readText(response: Response): Promise<Result<string, InvalidInput>> {
  if (!response.body) return Result.err(invalidPreview("missing response body"));
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_FILE_BYTES) return Result.err(invalidPreview("file exceeds preview limit"));
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }

  const decoded = Result.try(() =>
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
  if (Result.isError(decoded) || decoded.value.includes("\u0000"))
    return Result.err(invalidPreview("binary or invalid UTF-8 file"));
  return Result.ok(decoded.value);
}

const LANGUAGES = new Map([
  ["js", "javascript"],
  ["mjs", "javascript"],
  ["cjs", "javascript"],
  ["ts", "typescript"],
  ["py", "python"],
  ["rb", "ruby"],
  ["rs", "rust"],
  ["sh", "bash"],
  ["yml", "yaml"],
  ["md", "markdown"],
  ["kt", "kotlin"],
  ["cs", "csharp"],
]);

/** Skip stale line numbers and snippets that cannot fit the Discord message budget. */
export function buildGitHubCodeEmbed(link: GitHubCodeLink, source: string): APIEmbed | undefined {
  return renderSnippet(link, source).unwrapOr(undefined);
}

function renderSnippet(link: GitHubCodeLink, source: string): Result<APIEmbed, InvalidInput> {
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (link.endLine > lines.length) return Result.err(invalidPreview("line beyond end of file"));

  const lastLine = Math.min(link.endLine, link.startLine + MAX_LINES - 1);
  const code = lines
    .slice(link.startLine - 1, lastLine)
    .join("\n")
    // Prevent source fences from closing the Discord code block.
    .replace(/`{3,}/g, (run) => run.split("").join("\u200b"));
  const extension = link.blobPath.split(".").at(-1)?.toLowerCase() ?? "";
  const language = LANGUAGES.get(extension) ?? (/^[a-z]{1,12}$/.test(extension) ? extension : "");
  const range =
    link.startLine === link.endLine ? `:${link.startLine}` : `:${link.startLine}-${link.endLine}`;
  // Only a full commit SHA gives us an unambiguous ref/path boundary. Preserve
  // branch and tag refs rather than mistake part of a slash-containing ref for a directory.
  const path = Result.try(() => decodeURIComponent(link.blobPath.replace(/^[a-f\d]{40}\//i, "")));
  if (Result.isError(path)) return Result.err(invalidPreview("invalid path encoding"));
  const title = `${sliceText(path.value, 256 - range.length)}${range}`;
  const footer = `${link.repository} | Added by GitHub`;
  const truncated = lastLine < link.endLine || code.length > MAX_CODE_CHARS;
  const more = truncated ? `\n[Show more…](<${link.url}>)` : "";
  // Three previews share Discord's 6,000-character embed budget. Long source
  // links in the description count toward it, unlike the embed's title URL.
  const budget = Math.min(
    MAX_CODE_CHARS,
    MAX_EMBED_CHARS - title.length - footer.length - language.length - more.length - 10,
  );
  if (budget < 1) return Result.err(invalidPreview("link exceeds embed budget"));
  const snippet = truncated ? `${sliceText(code, budget)}\n…` : code;

  return Result.ok({
    color: 0x24292f,
    title,
    url: link.url,
    description: `\`\`\`${language}\n${snippet}\n\`\`\`${more}`,
    footer: {
      text: footer,
      icon_url: "https://github.githubassets.com/images/modules/logos_page/GitHub-Mark.png",
    },
  });
}

type GitHubCodeError = Transient | UpstreamError;
type GitHubRequest = (url: string, init: RequestInit) => Promise<Response>;

interface TextResponse {
  readonly text: string;
  readonly etag: string | undefined;
}

async function fetchText(
  request: GitHubRequest,
  url: string,
  signal: AbortSignal,
  options?: { readonly accept: string; readonly cached: TextResponse | undefined },
): Promise<Result<TextResponse | undefined, GitHubCodeError>> {
  const cached = options?.cached;
  const headers = {
    Accept: options?.accept ?? "application/vnd.github+json",
    "User-Agent": "wack-hacker-code-preview",
  };
  const loaded = await Result.tryPromise({
    try: async (): Promise<Result<TextResponse | undefined, UpstreamError>> => {
      const response = await request(url, {
        headers:
          cached?.etag === undefined ? headers : { ...headers, "If-None-Match": cached.etag },
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal,
      });
      if (response.redirected) {
        await response.body?.cancel();
        return Result.ok(undefined);
      }
      // Only a successful conditional request authorizes reuse of cached code.
      if (response.status === 304 && cached?.etag !== undefined) {
        await response.body?.cancel();
        return Result.ok(cached);
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404) return Result.ok(undefined);
        const limits = ["retry-after", "x-ratelimit-remaining", "x-ratelimit-reset"]
          .flatMap((name) => {
            const value = response.headers.get(name);
            return value === null ? [] : [`${name}=${value}`];
          })
          .join(", ");
        return Result.err(
          new UpstreamError({
            service: "github-code",
            status: response.status,
            detail: `code preview request failed${limits ? `; ${limits}` : ""}`,
          }),
        );
      }
      // GitHub returns directory listings as JSON even for raw requests.
      if (
        options?.accept === RAW_MEDIA_TYPE &&
        response.headers.get("content-type")?.split(";")[0] !== RAW_MEDIA_TYPE
      ) {
        await response.body?.cancel();
        return Result.ok(undefined);
      }
      const text = await readText(response);
      if (Result.isError(text)) return Result.ok(undefined);
      return Result.ok({ text: text.value, etag: response.headers.get("etag") ?? undefined });
    },
    catch: (cause) =>
      cause instanceof UpstreamError
        ? cause
        : new Transient({ operation: "fetch GitHub code preview", detail: messageOf(cause) }),
  });
  return Result.flatten(loaded);
}

function cacheSource(cache: Map<string, TextResponse>, key: string, value: TextResponse) {
  cache.set(key, value);
  let characters = 0;
  for (const entry of cache.values()) characters += entry.text.length;
  for (const [oldest, entry] of cache) {
    if (cache.size <= MAX_CACHED_FILES && characters <= MAX_CACHED_CHARS) break;
    cache.delete(oldest);
    characters -= entry.text.length;
  }
}

async function fetchBranch(
  request: GitHubRequest,
  link: GitHubCodeLink,
): Promise<Result<string | undefined, GitHubCodeError>> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  const metadata = fetchText(request, `https://api.github.com/repos/${link.repository}`, signal);
  // Fetch both in parallel, but withhold the source until GitHub confirms public access.
  const download = fetchText(
    request,
    `https://raw.githubusercontent.com/${link.repository}/${link.blobPath}`,
    signal,
  );
  try {
    const repository = await metadata;
    if (Result.isError(repository)) return Result.err(repository.error);
    if (!repository.value || !publicRepository.safeParse(repository.value.text).success)
      return Result.ok(undefined);
    return Result.map(await download, (file) => file?.text);
  } finally {
    controller.abort();
  }
}

/** Share active downloads. Recheck anonymous read access before each later preview. */
export function createGitHubCodeClient(deps: { readonly request?: GitHubRequest } = {}) {
  const request = deps.request ?? fetch;
  const cache = new Map<string, TextResponse>();
  const pending = new Map<string, Promise<Result<string | undefined, GitHubCodeError>>>();

  async function loadSource(link: GitHubCodeLink, key: string) {
    const [, commit, path] = /^([a-f\d]{40})\/(.+)$/i.exec(link.blobPath) ?? [];
    if (!commit || !path) return fetchBranch(request, link);

    // Anonymous contents requests establish public access and retrieve code together.
    const cached = cache.get(key);
    cache.delete(key);
    const file = await fetchText(
      request,
      `https://api.github.com/repos/${link.repository}/contents/${path}?ref=${commit}`,
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      { accept: RAW_MEDIA_TYPE, cached },
    );
    return Result.map(file, (value) => {
      if (value?.etag !== undefined) cacheSource(cache, key, value);
      return value?.text;
    });
  }

  return {
    preview: async (
      link: GitHubCodeLink,
    ): Promise<Result<APIEmbed | undefined, GitHubCodeError>> => {
      const [parsed] = findGitHubCodeLinks(link.url);
      if (
        !parsed ||
        parsed.url !== link.url ||
        parsed.repository !== link.repository ||
        parsed.blobPath !== link.blobPath ||
        parsed.startLine !== link.startLine ||
        parsed.endLine !== link.endLine
      )
        return Result.ok(undefined);
      const key = `${link.repository.toLowerCase()}/${link.blobPath}`;
      let loading = pending.get(key);
      if (!loading) {
        loading = loadSource(link, key).finally(() => pending.delete(key));
        pending.set(key, loading);
      }
      const loaded = await loading;
      if (Result.isError(loaded)) return Result.err(loaded.error);
      return Result.ok(
        loaded.value === undefined ? undefined : buildGitHubCodeEmbed(link, loaded.value),
      );
    },
  };
}

export type GitHubCodeClient = ReturnType<typeof createGitHubCodeClient>;
