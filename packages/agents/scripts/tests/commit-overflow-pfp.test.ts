/** @fileoverview Verify avatar access, rendering fidelity and reversible sticker edits. */

import { describe, expect, mock, test } from "bun:test";
import { ok } from "node:assert/strict";
import { createHash } from "node:crypto";

import { DISCORD_GUILD_ID } from "@repo/shared/discord";
import { wireNull } from "@repo/shared/json";
import { Result } from "better-result";
import sharp from "sharp";

import { generatePfp, pfpInputSchema } from "../../agent/lib/commit-overflow/avatar.ts";
import { moveHat, renderPfp } from "../../agent/lib/commit-overflow/render.ts";
import { readMediaBody } from "../../agent/lib/discord/media.ts";

function success<T, E>(result: Result<T, E>) {
  ok(Result.isOk(result));
  return result.value;
}

function failure<T, E>(result: Result<T, E>) {
  ok(Result.isError(result));
  return result.error;
}

function gradient() {
  const gray = Buffer.from(
    Array.from({ length: 128 * 128 }, (_, i) => (i * 17 + Math.floor(i / 128) * 13) % 256),
  );
  return sharp(gray, { raw: { width: 128, height: 128, channels: 1 } })
    .png()
    .toBuffer();
}

function squareIcon() {
  return sharp(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="#bbb"/><rect x="96" y="100" width="308" height="308"/></svg>',
    ),
  )
    .png()
    .toBuffer();
}

async function firstHatPixel(body: Buffer) {
  const rgb = await sharp(body).removeAlpha().raw().toBuffer();
  const pixel = rgb.indexOf(Buffer.from("ef3444", "hex")) / 3;
  expect(pixel).toBeGreaterThanOrEqual(0);
  return { x: pixel % 512, y: Math.floor(pixel / 512) };
}

describe("Commit Overflow rendering", () => {
  test("matches the website's Atkinson output including the 4×4 dot grid", async () => {
    const { body: png } = success(await renderPfp(await gradient(), { santaHat: false }));
    expect(await sharp(png).metadata()).toMatchObject({ format: "png", width: 512, height: 512 });
    const rgb = await sharp(png).removeAlpha().raw().toBuffer();
    // Raw RGB from commit-overflow-website@82d2ac6 makePfp(gradient()), independent of PNG encoding.
    expect(createHash("sha256").update(rgb).digest("hex")).toBe(
      "1f5ab12f10afe742fa9f5bbca5c0b35fe984f41d43c77cffcdcec96bcb00d7a4",
    );
  });

  test("a square icon gets a small hat on its upper-right corner inside the Discord crop", async () => {
    const icon = await squareIcon();
    const pixels = async (hat: boolean) =>
      sharp(success(await renderPfp(icon, { santaHat: hat })).body)
        .removeAlpha()
        .raw()
        .toBuffer();
    const auto = success(await renderPfp(icon, { santaHat: true }));
    const moved = success(
      await renderPfp(icon, { santaHat: true, hatOffsetX: -13, hatOffsetY: 7 }),
    );
    const origin = await firstHatPixel(auto.body);
    expect(await firstHatPixel(moved.body)).toEqual({ x: origin.x - 13, y: origin.y + 7 });
    const plain = await pixels(false);
    const festive = await pixels(true);
    let changed = 0;
    let outside = 0;
    let touchesCorner = false;
    for (let y = 0; y < 512; y += 4) {
      for (let x = 0; x < 512; x += 4) {
        const offset = (y * 512 + x) * 3;
        if (plain.readUIntBE(offset, 3) === festive.readUIntBE(offset, 3)) continue;
        changed++;
        if (x < 240 || y >= 168 || Math.hypot(x - 254, y - 254) > 256) outside++;
        if (x >= 380 && x < 404 && y >= 100 && y < 124) touchesCorner = true;
      }
    }
    expect(changed).toBeGreaterThan(400);
    expect(outside).toBe(0);
    expect(touchesCorner).toBe(true);
  });

  test("places the brim over the same head on solid and gradient backgrounds", async () => {
    async function firstRedPixel(gradientStep: number) {
      const pixels = Buffer.alloc(64 * 64 * 3);
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
          const head = y >= 25 && x >= 12 && x < 32;
          const offset = (y * 64 + x) * 3;
          pixels.fill(head ? 12 : 120 + gradientStep * (x + y), offset, offset + 3);
        }
      }
      const avatar = await sharp(pixels, { raw: { width: 64, height: 64, channels: 3 } })
        .png()
        .toBuffer();
      const { body: png } = success(await renderPfp(avatar, { santaHat: true }));
      const rgb = await sharp(png).removeAlpha().raw().toBuffer();
      return rgb.indexOf(Buffer.from("ef3444", "hex")) / 3;
    }
    const solid = await firstRedPixel(0);
    expect(solid % 512).toBeLessThan(256);
    expect(Math.floor(solid / 512)).toBeGreaterThan(120);
    expect(await firstRedPixel(1)).toBe(solid);
  });

  test("the hat follows an off-center silhouette on a transparent background", async () => {
    const silhouette = Buffer.alloc(64 * 64 * 4);
    for (let y = 25; y < 64; y++) {
      for (let x = 33; x < 53; x++) silhouette.writeUInt32BE(0xeeeeeeff, (y * 64 + x) * 4);
    }
    const avatar = await sharp(silhouette, { raw: { width: 64, height: 64, channels: 4 } })
      .png()
      .toBuffer();
    const { body: png } = success(await renderPfp(avatar, { santaHat: true }));
    const rgb = await sharp(png).removeAlpha().raw().toBuffer();
    const red = rgb.indexOf(Buffer.from("ef3444", "hex")) / 3;
    expect(red % 512).toBeGreaterThan(256);
    expect(Math.floor(red / 512)).toBeGreaterThan(120);
    expect(Math.floor(red / 512)).toBeLessThan(200);
    expect(rgb.subarray(red * 3, red * 3 + 12).toString("hex")).toBe("ef3444".repeat(4));
  });
});

const viewer = {
  user: { id: "141111111111111111", username: "viewer", avatar: "a_" + "b".repeat(32) },
};
const other = { user: { id: "142222222222222222", username: "builder", avatar: "c".repeat(32) } };
const members = `/guilds/${DISCORD_GUILD_ID}/members`;

function fixture() {
  const downloads: string[] = [];
  const ctx: Parameters<typeof generatePfp>[1] = {
    requesterId: viewer.user.id,
    signal: new AbortController().signal,
    rest: {
      get: async (route, options) => {
        if (route === `${members}/${viewer.user.id}`) return viewer;
        if (route === `${members}/${other.user.id}`) return other;
        expect(route).toBe(`${members}/search`);
        expect(options?.query?.get("query")).toBe("builder");
        return [{ ...viewer, nick: "builder" }, other];
      },
    },
    optedOut: async () => false,
    loadEdit: async () => undefined,
    download: async (url, init) => {
      expect(init.redirect).toBe("error");
      downloads.push(url);
      return new Response(await gradient());
    },
  };
  return { ctx, downloads };
}

describe("Commit Overflow Discord avatars", () => {
  test("defaults to the authenticated user's static avatar without a hat", async () => {
    const { ctx, downloads } = fixture();
    const picture = success(await generatePfp(pfpInputSchema.parse({}), ctx));
    expect(picture).toMatchObject({ filename: "commit-overflow-viewer.png" });
    expect(downloads).toEqual([
      `https://cdn.discordapp.com/avatars/${viewer.user.id}/${viewer.user.avatar}.png?size=512`,
    ]);
  });

  test("adds the Santa hat to the requester's avatar on a second call", async () => {
    const { ctx, downloads } = fixture();
    const plain = success(await generatePfp(pfpInputSchema.parse({}), ctx));
    const festive = success(await generatePfp(pfpInputSchema.parse({ santaHat: true }), ctx));
    expect(festive).toMatchObject({ filename: "commit-overflow-viewer-santa.png" });
    expect(downloads).toHaveLength(2);
    expect(downloads[1]).toBe(downloads[0]);
    expect(festive.body.equals(plain.body)).toBe(false);
    expect(festive.alt).toContain("Santa hat");
  });

  test.each([other.user.id, `<@${other.user.id}>`, "@BuiLder"])(
    "resolves %s to the exact guild member",
    async (member) => {
      const { ctx, downloads } = fixture();
      const picture = success(
        await generatePfp(pfpInputSchema.parse({ member, santaHat: true }), ctx),
      );
      expect(picture).toMatchObject({
        filename: "commit-overflow-builder-santa.png",
        editorUrl: "https://commit.purduehackers.com/pfp-generator?username=builder",
      });
      expect(downloads).toEqual([
        `https://cdn.discordapp.com/avatars/${other.user.id}/${other.user.avatar}.png?size=512`,
      ]);
    },
  );

  test("uses the matching Discord default avatar", async () => {
    const { ctx, downloads } = fixture();
    const picture = success(
      await generatePfp(
        { santaHat: false },
        {
          ...ctx,
          rest: { get: async () => ({ user: { ...viewer.user, avatar: wireNull } }) },
        },
      ),
    );
    expect(picture.memberId).toBe(viewer.user.id);
    expect(downloads).toEqual(["https://cdn.discordapp.com/embed/avatars/4.png"]);
  });
});

describe("Commit Overflow avatar privacy and download limits", () => {
  test("never fetches an opted-out, missing, ambiguous or pending member's picture", async () => {
    const { ctx, downloads } = fixture();
    const input = { member: "builder", santaHat: false };
    const denied = failure(
      await generatePfp(input, { ...ctx, optedOut: async (id) => id === other.user.id }),
    );
    expect(denied._tag).toBe("InvalidInput");
    for (const hits of [[], [viewer], [other, other], [{ ...other, pending: true }]]) {
      const rest = { get: async (route: string) => (route.endsWith("/search") ? hits : viewer) };
      expect(failure(await generatePfp(input, { ...ctx, rest })).message).toBe(denied.message);
    }
    const pending = { get: async () => ({ ...viewer, pending: true }) };
    expect(failure(await generatePfp(input, { ...ctx, rest: pending })).message).toBe(
      denied.message,
    );
    expect(downloads).toHaveLength(0);
  });

  test("rejects arbitrary URLs, oversized responses and invalid images", async () => {
    expect(pfpInputSchema.safeParse({ member: "https://example.org/avatar.png" }).success).toBe(
      false,
    );
    const { ctx } = fixture();
    const jpeg = await sharp(await gradient())
      .jpeg()
      .toBuffer();
    for (const body of [Buffer.alloc(4_000_001), Buffer.from("broken"), jpeg, undefined]) {
      const result = await generatePfp(
        { santaHat: false },
        { ...ctx, download: async () => new Response(body) },
      );
      expect(failure(result)._tag).toBe("UpstreamError");
    }
  });

  test("cancels oversized streams and rejects interrupted downloads", async () => {
    const cancel = mock(() => {});
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2));
        controller.enqueue(Uint8Array.of(3, 4));
      },
      cancel,
    });
    const result = await readMediaBody(new Response(oversized), 3);
    expect(failure(result)).toMatchObject({
      _tag: "UpstreamError",
      detail: "Media exceeds 3 bytes",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("Stream interrupted"));
      },
    });
    expect(failure(await readMediaBody(new Response(broken), 3))._tag).toBe("Transient");
  });

  test("keeps missing members private and reports Discord and storage outages separately", async () => {
    const { ctx, downloads } = fixture();
    const input = { santaHat: false };
    const get = mock(ctx.rest.get);
    const lookup = () => generatePfp(input, { ...ctx, rest: { get } });
    get.mockRejectedValueOnce(Object.assign(new Error("Unknown member"), { status: 404 }));
    expect(failure(await lookup())._tag).toBe("InvalidInput");
    get.mockRejectedValueOnce(Object.assign(new Error("Missing permission"), { status: 403 }));
    expect(failure(await lookup())).toMatchObject({ _tag: "UpstreamError", status: 403 });
    get.mockResolvedValueOnce({ user: { id: "invalid" } });
    expect(failure(await lookup())._tag).toBe("UpstreamError");
    get.mockRejectedValueOnce(new Error("Offline"));
    expect(failure(await lookup())._tag).toBe("Transient");
    const optedOut = mock(ctx.optedOut).mockRejectedValueOnce(new Error("Offline"));
    expect(failure(await generatePfp(input, { ...ctx, optedOut }))._tag).toBe("Transient");
    expect(downloads).toHaveLength(0);
  });
});

describe("Commit Overflow hat nudges", () => {
  test("returns applied offsets for successive nudges and resets to automatic placement", async () => {
    const { ctx } = fixture();
    let saved: unknown;
    const render = async (change: {
      hatOffsetX?: number;
      hatOffsetY?: number;
      resetHat?: boolean;
    }) => {
      const input = pfpInputSchema.parse({ santaHat: true, ...change });
      const picture = success(await generatePfp(input, { ...ctx, loadEdit: async () => saved }));
      saved = structuredClone(picture.edit);
      return { ...picture, pixel: await firstHatPixel(picture.body) };
    };
    const auto = await render({});
    const right = await render({ hatOffsetX: 10 });
    expect(right.pixel).toEqual({ x: auto.pixel.x + 10, y: auto.pixel.y });
    const up = await render({ hatOffsetY: -9 });
    expect(up.pixel).toEqual({ x: right.pixel.x, y: right.pixel.y - 9 });
    const edge = await render({ hatOffsetX: 512, hatOffsetY: -512 });
    expect(edge.hatOffsetX).toBeLessThan(512);
    expect(edge.hatOffsetY).toBeGreaterThan(-512);
    expect(edge.pixel).toEqual({
      x: auto.pixel.x + (edge.hatOffsetX ?? 0),
      y: auto.pixel.y + (edge.hatOffsetY ?? 0),
    });
    expect((await render({ resetHat: true })).body.equals(auto.body)).toBe(true);
  });

  test("moving a tilted hat after changing Discord avatars only translates the original sticker", async () => {
    const { ctx, downloads } = fixture();
    const icon = await squareIcon();
    const first = success(
      await generatePfp({ santaHat: true }, { ...ctx, download: async () => new Response(icon) }),
    );
    ok(first.edit);
    const moved = success(
      await generatePfp(
        { santaHat: true, hatOffsetX: -8 },
        {
          ...ctx,
          rest: { get: async () => ({ user: { ...viewer.user, avatar: "d".repeat(32) } }) },
          loadEdit: async (id) => {
            expect(id).toBe(viewer.user.id);
            return structuredClone(first.edit);
          },
        },
      ),
    );
    expect(downloads).toHaveLength(0);
    expect(moved.edit).toEqual({ ...first.edit, horizontal: -8 });
    const expected = success(await renderPfp(icon, { santaHat: true, hatOffsetX: -8 }));
    expect(moved.body.equals(expected.body)).toBe(true);
    const origin = await firstHatPixel(first.body);
    expect(await firstHatPixel(moved.body)).toEqual({ ...origin, x: origin.x - 8 });
  });

  test("expired edits never redraw from the current avatar and opt-outs block reads", async () => {
    const { ctx, downloads } = fixture();
    const input = { santaHat: true, hatOffsetX: 8 };
    expect(failure(await generatePfp(input, ctx))).toMatchObject({
      _tag: "InvalidInput",
      subject: "hat edit",
    });
    expect(downloads).toHaveLength(0);
    const loadEdit = mock(ctx.loadEdit);
    const denied = await generatePfp(input, {
      ...ctx,
      optedOut: async () => true,
      loadEdit,
    });
    expect(failure(denied)._tag).toBe("InvalidInput");
    expect(loadEdit).not.toHaveBeenCalled();
  });

  test("rejects fractional and out-of-range offsets", () => {
    expect(pfpInputSchema.safeParse({ santaHat: true, hatOffsetX: 0.5 }).success).toBe(false);
    expect(pfpInputSchema.safeParse({ santaHat: true, hatOffsetY: -513 }).success).toBe(false);
  });
});

describe("Commit Overflow hat rotation and sizing", () => {
  test("a quarter turn rotates the red pixels clockwise around the sticker center", async () => {
    const first = success(await renderPfp(await squareIcon(), { santaHat: true }));
    ok(first.edit);
    const { initialLeft, initialTop, width, height } = first.edit;
    const turned = success(await moveHat(first.edit, { santaHat: true, hatRotationDegrees: 90 }));
    const left = initialLeft + (width - height) / 2 + turned.hatOffsetX;
    const top = initialTop + (height - width) / 2 + turned.hatOffsetY;
    const patch = async (body: Buffer, x: number, y: number, w: number, h: number) =>
      sharp(body).extract({ left: x, top: y, width: w, height: h }).removeAlpha().raw().toBuffer();
    const before = await patch(first.body, initialLeft, initialTop, width, height);
    const after = await patch(turned.body, left, top, height, width);
    let red = 0;
    let matched = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (before.readUIntBE((y * width + x) * 3, 3) !== 0xef3444) continue;
        red++;
        if (after.readUIntBE((x * height + height - 1 - y) * 3, 3) === 0xef3444) matched++;
      }
    }
    expect(red).toBeGreaterThan(100);
    expect(matched).toBe(red);
  });

  test("resizing, rotating and nudging reuse the original layers and reset independently", async () => {
    const { ctx, downloads } = fixture();
    let saved: unknown;
    const apply = async (changes: Record<string, number | boolean>) => {
      const result = success(
        await generatePfp(pfpInputSchema.parse(changes), {
          ...ctx,
          loadEdit: async () => saved,
        }),
      );
      ok(result.edit);
      saved = structuredClone(result.edit);
      return result;
    };
    const initial = await apply({ santaHat: true });
    const small = await apply({ hatSizeChangePercent: -50 });
    const redCount = async (body: Buffer) => {
      const rgb = await sharp(body).removeAlpha().raw().toBuffer();
      let count = 0;
      for (let i = 0; i < rgb.length; i += 3) if (rgb.readUIntBE(i, 3) === 0xef3444) count++;
      return count;
    };
    expect(await redCount(small.body)).toBe((await redCount(initial.body)) / 4);
    const angled = await apply({ hatRotationDegrees: -15, hatSizeChangePercent: 20 });
    expect(angled.edit).toMatchObject({ rotation: -15, scale: 0.6, horizontal: 0, vertical: 0 });
    const moved = await apply({ hatOffsetX: 8 });
    expect(moved.edit).toEqual({ ...angled.edit, horizontal: 8 });
    expect((await apply({ resetHatPosition: true })).body.equals(angled.body)).toBe(true);
    expect((await apply({ resetHat: true })).body.equals(initial.body)).toBe(true);
    expect(downloads).toHaveLength(1);
  });

  test("new custom hats respect canvas limits and reject invalid changes", async () => {
    const { ctx } = fixture();
    const input = pfpInputSchema.parse({
      freshHat: true,
      hatRotationDegrees: 45,
      hatSizeChangePercent: 200,
    });
    const result = success(await generatePfp(input, ctx));
    expect(result).toMatchObject({
      sizeLimited: true,
      positionLimited: true,
      hatRotationFromOriginal: 45,
    });
    expect(pfpInputSchema.safeParse({ hatSizeChangePercent: -100 }).success).toBe(false);
    expect(pfpInputSchema.safeParse({ hatRotationDegrees: 361 }).success).toBe(false);
  });
});
