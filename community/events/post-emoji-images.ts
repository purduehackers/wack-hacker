/** @fileoverview Collect Discord-hosted images and prepare bounded JPEGs for reaction scoring. */

import { Result } from "better-result";
import type { Attachment, Embed } from "discord.js";
import sharp from "sharp";

import { InvalidInput, messageOf, Transient, UpstreamError } from "../../shared/core/errors.ts";
import { MAX_VIDEO_BYTES, videoFrames } from "./post-video.ts";

export interface PostEmojiImage {
  readonly data: Uint8Array;
  readonly mediaType: "image/jpeg";
}

interface MediaContent {
  readonly attachments: {
    values(): IterableIterator<Pick<Attachment, "url" | "contentType" | "name" | "size">>;
  };
  readonly embeds: readonly Pick<Embed, "image" | "thumbnail">[];
}

interface PostImageMessage extends MediaContent {
  readonly messageSnapshots: { values(): IterableIterator<MediaContent> };
}

const MAX_IMAGES = 10;
const MAX_INPUT_BYTES = 12 * 1_024 * 1_024;
const TRUSTED_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

function isDiscordMedia(url: URL | null): url is URL {
  if (
    !url ||
    url.protocol !== "https:" ||
    !TRUSTED_HOSTS.has(url.hostname) ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  )
    return false;
  return true;
}

/** Direct/forwarded attachments first, then Discord-proxied embed images. */
export function postImageUrls(message: PostImageMessage): readonly URL[] {
  const posts = [message, ...message.messageSnapshots.values()];
  const urls = new Map<string, URL>();
  const add = (value: string) => {
    const url = URL.parse(value);
    if (!isDiscordMedia(url)) return;
    const key = `${url.origin}${url.pathname}`;
    if (!urls.has(key)) urls.set(key, url);
  };
  for (const source of posts) {
    for (const attachment of source.attachments.values()) {
      if (
        attachment.size <= MAX_INPUT_BYTES &&
        (attachment.contentType?.startsWith("image/") ||
          /\.(?:png|jpe?g|gif|webp|avif|heic)$/iu.test(attachment.name))
      ) {
        add(attachment.url);
      }
    }
  }
  for (const source of posts) {
    for (const embed of source.embeds) {
      for (const image of [embed.image, embed.thumbnail]) {
        if (image) add(image.proxyURL ?? image.url);
      }
    }
  }
  return [...urls.values()].slice(0, MAX_IMAGES);
}

function oversizedImage() {
  return new InvalidInput({ subject: "post image", issues: ["exceeds byte limit"] });
}

/** Preserve the full frame in a still JPEG with each side between 280 and 1024px. */
export async function preparePostImage(
  data: Uint8Array,
): Promise<Result<PostEmojiImage, InvalidInput>> {
  if (data.byteLength > MAX_INPUT_BYTES) return Result.err(oversizedImage());
  return Result.tryPromise({
    try: async (): Promise<PostEmojiImage> => {
      const resized = await sharp(data, { limitInputPixels: 40_000_000, pages: 1 })
        .rotate()
        .resize({ width: 1_024, height: 1_024, fit: "inside", withoutEnlargement: true })
        .flatten({ background: "white" })
        .jpeg({ quality: 85, progressive: false })
        .timeout({ seconds: 3 })
        .toBuffer({ resolveWithObject: true });
      const padded = await sharp(resized.data)
        .extend({
          top: 0,
          bottom: Math.max(0, 280 - resized.info.height),
          left: 0,
          right: Math.max(0, 280 - resized.info.width),
          background: "white",
        })
        .jpeg({ quality: 85, progressive: false })
        .toBuffer();
      return { data: padded, mediaType: "image/jpeg" };
    },
    catch: (cause) => new InvalidInput({ subject: "post image", issues: [messageOf(cause)] }),
  });
}

async function download(url: URL, signal: AbortSignal, limit: number) {
  const result = await Result.tryPromise({
    try: async (): Promise<Result<Uint8Array, InvalidInput | UpstreamError>> => {
      // Never send Discord credentials or follow a redirect to another host.
      const response = await fetch(url, {
        signal,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
      });
      if (response.status !== 200 || response.redirected || !response.body) {
        await response.body?.cancel();
        return Result.err(
          new UpstreamError({
            service: "Discord CDN",
            status: response.status,
            detail: "unable to download post media",
          }),
        );
      }
      if (Number(response.headers.get("content-length")) > limit) {
        await response.body.cancel();
        return Result.err(oversizedImage());
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > limit) return Result.err(oversizedImage());
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel();
      }
      return Result.ok(Buffer.concat(chunks));
    },
    /** A transport error can contain a signed media URL. */
    catch: () => new Transient({ operation: "download post media", detail: "CDN read failed" }),
  });
  return Result.flatten(result);
}

function videoUrls(message: PostImageMessage): URL[] {
  const seen = new Map<string, URL>();
  for (const source of [message, ...message.messageSnapshots.values()]) {
    for (const file of source.attachments.values()) {
      if (
        file.size > MAX_VIDEO_BYTES ||
        !(
          file.contentType?.startsWith("video/") ||
          /\.(?:mp4|mov|webm|m4v|mkv|avi)$/iu.test(file.name)
        )
      )
        continue;
      const url = URL.parse(file.url);
      if (!isDiscordMedia(url) || seen.has(url.pathname)) continue;
      seen.set(url.pathname, url);
    }
  }
  return [...seen.values()].slice(0, 2);
}

async function downloadImage(url: URL, signal: AbortSignal) {
  const bytes = await download(url, signal, MAX_INPUT_BYTES);
  if (Result.isError(bytes)) return Result.err(bytes.error);
  return preparePostImage(bytes.value);
}

/** Download each image once and reuse its bytes for every scoring batch. */
export async function loadPostImages(
  message: PostImageMessage,
): Promise<readonly PostEmojiImage[]> {
  const urls = postImageUrls(message);
  const images: PostEmojiImage[] = [];
  const signal = AbortSignal.timeout(8_000);
  for (let index = 0; index < urls.length && !signal.aborted; index += 3) {
    const [batch, errors] = await Result.partitionAsync(
      urls.slice(index, index + 3).map((target) => downloadImage(target, signal)),
    );
    images.push(...batch);
    for (const error of errors)
      console.warn("could not prepare post image for emoji selection", messageOf(error));
  }
  for (const target of videoUrls(message)) {
    if (images.length >= MAX_IMAGES || signal.aborted) break;
    const bytes = await download(target, signal, MAX_VIDEO_BYTES);
    if (Result.isError(bytes)) {
      console.warn("could not download post video", messageOf(bytes.error));
      continue;
    }
    const samples = await videoFrames(bytes.value, signal);
    if (Result.isError(samples)) {
      console.warn("could not prepare post video for emoji selection", messageOf(samples.error));
      continue;
    }
    for (const frame of samples.value.slice(0, MAX_IMAGES - images.length)) {
      if (signal.aborted) break;
      const prepared = await preparePostImage(frame);
      if (Result.isOk(prepared)) images.push(prepared.value);
    }
  }
  return images;
}
