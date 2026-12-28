import { messageOf } from "@repo/shared/errors";
import type { Attachment, Embed } from "discord.js";
import sharp from "sharp";

import { videoFrames } from "./post-video.ts";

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
const MAX_VIDEO_BYTES = 32 * 1_024 * 1_024;
const TRUSTED_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

function discordImageUrl(value: string): URL | undefined {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    !TRUSTED_HOSTS.has(url.hostname) ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return undefined;
  }
  return url;
}

/** Direct/forwarded attachments first, then Discord-proxied embed images. */
export function postImageUrls(message: PostImageMessage): readonly URL[] {
  const posts = [message, ...message.messageSnapshots.values()];
  const urls = new Map<string, URL>();
  const add = (value: string) => {
    const url = discordImageUrl(value);
    if (url) {
      const key = `${url.origin}${url.pathname}`;
      if (!urls.has(key)) urls.set(key, url);
    }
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

/** Preserve the full frame in a still JPEG with each side between 280 and 1024px. */
export async function preparePostImage(data: Uint8Array): Promise<PostEmojiImage> {
  if (data.byteLength > MAX_INPUT_BYTES) throw new Error("Post image exceeds byte limit");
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
}

async function download(url: URL, signal: AbortSignal, limit: number): Promise<Uint8Array> {
  // Never follow a CDN redirect to an arbitrary host. No Discord auth is sent.
  const response = await fetch(url, { signal, redirect: "error" });
  if (!response.ok || !response.body) throw new Error(`Post media HTTP ${response.status}`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) throw new Error("Post media exceeds byte limit");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks);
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
      const url = discordImageUrl(file.url);
      if (!url || seen.has(url.pathname)) continue;
      seen.set(url.pathname, url);
    }
  }
  return [...seen.values()].slice(0, 2);
}

/** Download once; the prepared bytes are reused for all scoring batches. */
export async function loadPostImages(
  message: PostImageMessage,
): Promise<readonly PostEmojiImage[]> {
  const urls = postImageUrls(message);
  const images: PostEmojiImage[] = [];
  const signal = AbortSignal.timeout(8_000);
  for (let index = 0; index < urls.length; index += 3) {
    const outcomes = await Promise.allSettled(
      urls
        .slice(index, index + 3)
        .map((target) => download(target, signal, MAX_INPUT_BYTES).then(preparePostImage)),
    );
    for (const result of outcomes) {
      if (result.status === "fulfilled") images.push(result.value);
      else
        console.warn("could not prepare post image for emoji selection", messageOf(result.reason));
    }
  }
  // Decode one attachment at a time under the same deadline and visual budget.
  for (const target of videoUrls(message)) {
    if (images.length >= MAX_IMAGES || signal.aborted) break;
    try {
      const samples = await videoFrames(await download(target, signal, MAX_VIDEO_BYTES), signal);
      for (const frame of samples.slice(0, MAX_IMAGES - images.length)) {
        images.push(await preparePostImage(frame));
      }
    } catch (cause) {
      console.warn("could not prepare post video for emoji selection", messageOf(cause));
    }
  }
  return images;
}
