import { describe, expect, spyOn, test } from "bun:test";

import type { Embed } from "discord.js";
import sharp from "sharp";

import { loadPostImages, postImageUrls, preparePostImage } from "../../events/post-emoji-images.ts";
import { MAX_VIDEO_BYTES, videoFrames } from "../../events/post-video.ts";

function attachment(url: string, name = "work.png") {
  return { url, name, size: 100, contentType: "image/png" };
}

type PostEmbed = Pick<Embed, "image" | "thumbnail">;

function media(files: ReturnType<typeof attachment>[] = [], embeds: PostEmbed[] = []) {
  return { attachments: new Map(files.map((item, index) => [String(index), item])), embeds };
}

function post(items: ReturnType<typeof attachment>[] = [], embeds: PostEmbed[] = []) {
  return { ...media(items, embeds), messageSnapshots: new Map<string, ReturnType<typeof media>>() };
}

describe("post images", () => {
  test("includes direct and forwarded attachments and Discord-proxied embeds", () => {
    const direct = "https://cdn.discordapp.com/attachments/1/2/direct.png?ex=signature";
    const forwarded = "https://cdn.discordapp.com/attachments/1/3/forwarded.png";
    const proxy = "https://media.discordapp.net/external/abcd/example.org/work.png";
    const message = post(
      [attachment(direct)],
      [
        {
          image: { url: "https://example.org/work.png", proxyURL: proxy },
          thumbnail: { url: "https://example.org/work.png", proxyURL: proxy },
        },
      ],
    );
    message.messageSnapshots.set("forward", media([attachment(forwarded), attachment(direct)]));
    expect(postImageUrls(message).map((url) => url.href)).toEqual([direct, forwarded, proxy]);
  });

  test("rejects arbitrary URLs and oversized files, caps the image count", () => {
    const message = post([
      attachment("http://cdn.discordapp.com/work.png"),
      attachment("https://cdn.discordapp.com.evil.test/work.png"),
      attachment("https://127.0.0.1/work.png"),
      attachment("https://user:password@cdn.discordapp.com/work.png"),
      attachment("https://cdn.discordapp.com:1234/work.png"),
      { ...attachment("https://cdn.discordapp.com/large.png"), size: 20_000_000 },
      ...Array.from({ length: 12 }, (_, index) =>
        attachment(`https://cdn.discordapp.com/${index}.png`),
      ),
    ]);
    expect(postImageUrls(message)).toHaveLength(10);
    expect(postImageUrls(message)[0]?.pathname).toBe("/0.png");
  });

  test("converts and pads narrow transparent images into valid still JPEGs", async () => {
    const source = await sharp({
      create: { width: 2_000, height: 100, channels: 4, background: "transparent" },
    })
      .webp()
      .toBuffer();
    const result = await preparePostImage(source);
    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    const image = result.value;
    const metadata = await sharp(image.data).metadata();
    expect(image.mediaType).toBe("image/jpeg");
    expect(metadata.format).toBe("jpeg");
    expect(metadata.width).toBe(1_024);
    expect(metadata.height).toBe(280);
    expect(metadata.hasAlpha).toBe(false);
  });

  test("rejects malformed or oversized image bytes", async () => {
    for (const source of [new Uint8Array([1, 2]), new Uint8Array(12 * 1_024 * 1_024 + 1)]) {
      const result = await preparePostImage(source);
      expect(result).toMatchObject({ error: { _tag: "InvalidInput", subject: "post image" } });
    }
  });
});

describe("post image downloads", () => {
  test("keeps a valid sibling when the CDN refuses a request or sends too much data", async () => {
    const bytes = await sharp({
      create: { width: 300, height: 300, channels: 3, background: "blue" },
    })
      .png()
      .toBuffer();
    const request = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockResolvedValueOnce(new Response(new Uint8Array(12 * 1_024 * 1_024 + 1)))
      .mockResolvedValue(new Response(bytes));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const images = await loadPostImages(
        post(
          ["missing", "oversized", "valid"].map((name) =>
            attachment(`https://cdn.discordapp.com/${name}.png`),
          ),
        ),
      );
      expect(images).toHaveLength(1);
      expect(images[0]?.mediaType).toBe("image/jpeg");
      expect(request).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      request.mockRestore();
    }
  });

  test("downloads image bytes without auth and disallows redirects", async () => {
    const bytes = await sharp({
      create: { width: 300, height: 300, channels: 3, background: "red" },
    })
      .png()
      .toBuffer();
    const request = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_url: string | URL | Request, options?: RequestInit) => {
          expect(options?.redirect).toBe("error");
          expect(options?.credentials).toBe("omit");
          expect(options?.cache).toBe("no-store");
          expect(options?.headers).toBeUndefined();
          return new Response(bytes);
        },
        { preconnect: fetch.preconnect },
      ),
    );
    try {
      const images = await loadPostImages(
        post([attachment("https://cdn.discordapp.com/work.png")]),
      );
      expect(images).toHaveLength(1);
      expect(images[0]?.data.byteLength).toBeGreaterThan(0);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      request.mockRestore();
    }
  });

  test("rejects oversized, partial or redirected media before decoding", async () => {
    const source = await sharp({
      create: { width: 4, height: 4, channels: 3, background: "red" },
    })
      .png()
      .toBuffer();
    const redirected = new Response(source);
    Object.defineProperty(redirected, "redirected", { value: true });
    const request = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(source, { headers: { "content-length": "99999999" } }))
      .mockResolvedValueOnce(new Response(source, { status: 206 }))
      .mockResolvedValue(redirected);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const files = ["large", "partial", "redirect"].map((name) =>
        attachment(`https://cdn.discordapp.com/${name}.png`),
      );
      expect(await loadPostImages(post(files))).toEqual([]);
      expect(request).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
      request.mockRestore();
    }
  });
});

test("extracts distinct frames from a forwarded video and skips unsafe or duplicate downloads", async () => {
  const clip =
    await Bun.$`ffmpeg -v error -f lavfi -i testsrc2=size=320x240:rate=5 -t 5 -c:v mpeg4 -movflags frag_keyframe+empty_moov -f mp4 pipe:1`
      .env({ PATH: process.env.PATH ?? "" })
      .quiet()
      .arrayBuffer();
  const file = {
    ...attachment("https://cdn.discordapp.com/video.mp4", "video.mp4"),
    contentType: "video/mp4",
  };
  const message = post([
    { ...file, url: "https://example.org/video.mp4" },
    { ...file, url: "https://cdn.discordapp.com/huge.mp4", size: 100_000_000 },
  ]);
  message.messageSnapshots.set("forward", media([file, file]));
  const request = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => new Response(clip), { preconnect: fetch.preconnect }),
  );
  const decoder = spyOn(Bun, "spawn");
  try {
    const images = await loadPostImages(message);
    expect(request).toHaveBeenCalledTimes(1);
    expect(decoder).toHaveBeenCalledTimes(1);
    expect(decoder).toHaveBeenCalledWith(
      expect.arrayContaining(["ffmpeg", "-protocol_whitelist", "file", "-nostdin", "-max_pixels"]),
      expect.objectContaining({
        env: { PATH: process.env.PATH },
        timeout: 5000,
        killSignal: "SIGKILL",
      }),
    );
    expect(images).toHaveLength(3);
    expect(new Set(images.map((sample) => Bun.hash(sample.data))).size).toBe(3);
    for (const sample of images) expect((await sharp(sample.data).metadata()).format).toBe("jpeg");
  } finally {
    decoder.mockRestore();
    request.mockRestore();
  }
});

test("the decoder skips oversized files and cancelled work", async () => {
  const decoder = spyOn(Bun, "spawn");
  try {
    const over = await videoFrames(new Uint8Array(MAX_VIDEO_BYTES + 1), AbortSignal.timeout(1000));
    const cancelled = await videoFrames(new Uint8Array([1]), AbortSignal.abort());
    expect(over.isErr()).toBe(true);
    expect(cancelled.isErr()).toBe(true);
    expect(decoder).not.toHaveBeenCalled();
  } finally {
    decoder.mockRestore();
  }
});

test("malformed video leaves the caption available for scoring", async () => {
  const file = {
    ...attachment("https://cdn.discordapp.com/video.mov", "video.mov"),
    contentType: "video/quicktime",
  };
  const request = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => new Response("invalid clip"), { preconnect: fetch.preconnect }),
  );
  try {
    expect(await loadPostImages(post([file]))).toEqual([]);
  } finally {
    request.mockRestore();
  }
});
