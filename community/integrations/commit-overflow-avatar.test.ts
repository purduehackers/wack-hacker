/** @fileoverview Verify avatar access, rendering fidelity and reversible sticker edits. */

import { describe, expect, test } from "bun:test";
import { ok } from "node:assert/strict";
import { createHash } from "node:crypto";

import { Result } from "better-result";
import {
  AttachmentBuilder,
  SlashCommandSubcommandBuilder,
  type InteractionEditReplyOptions,
} from "discord.js";
import sharp from "sharp";
import { z } from "zod";

import { DISCORD_GUILD_ID } from "../../shared/core/discord/index.ts";
import { wireNull } from "../../shared/core/json.ts";
import { renderPfp } from "./commit-overflow-avatar-render.ts";
import { avatar, avatarCommand } from "./commit-overflow-avatar.ts";

function success<T, E>(result: Result<T, E>) {
  ok(Result.isOk(result));
  return result.value;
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

function invocation(values: Record<string, number | boolean> = {}) {
  return {
    guildId: DISCORD_GUILD_ID,
    channelId: "141111111111111111",
    user: { id: "142222222222222222", avatar: "a_" + "b".repeat(32), bot: false },
    options: {
      getInteger(name: string) {
        const value = values[name];
        return z.int().safeParse(value).data ?? wireNull;
      },
      getBoolean(name: string) {
        const value = values[name];
        return z.boolean().safeParse(value).data ?? wireNull;
      },
    },
  };
}

function fixture() {
  let optedOut = false;
  const edits = new Map<string, unknown>();
  const requests: string[] = [];
  const redis = {
    async get(key: string) {
      return edits.get(key);
    },
    async set(key: string, value: unknown, options?: { ex?: number }) {
      expect(options?.ex).toBe(86_400);
      edits.set(key, value);
      return "OK" as const;
    },
    async sismember(key: string) {
      return key.includes("opted-in") ? Number(!optedOut) : Number(optedOut);
    },
  };
  const download = async (url: string, options: RequestInit) => {
    requests.push(url);
    expect(options.redirect).toBe("error");
    expect(options.credentials).toBe("omit");
    return new Response(await gradient(), { headers: { "content-type": "image/png" } });
  };
  return {
    redis,
    download,
    requests,
    edits,
    withdraw: () => {
      optedOut = true;
    },
  };
}

function attachment(reply: InteractionEditReplyOptions) {
  const file = reply.files?.[0];
  ok(file instanceof AttachmentBuilder);
  expect(file.name).toBe("commit-overflow.png");
  ok(Buffer.isBuffer(file.attachment));
  return file.attachment;
}

describe("Commit Overflow private avatar command", () => {
  test("only Discord selects the owner and photo", async () => {
    const command = avatarCommand(new SlashCommandSubcommandBuilder()).toJSON();
    expect(command.options?.map((option) => option.name)).toEqual([
      "hat",
      "x",
      "y",
      "rotation",
      "scale",
      "reset",
      "reset-position",
    ]);
    const { redis, download, requests, edits } = fixture();
    const interaction = invocation();
    const photo = attachment(await avatar(interaction, redis, download));
    expect(await sharp(photo).metadata()).toMatchObject({ width: 512, height: 512, format: "png" });
    expect(requests).toEqual([
      `https://cdn.discordapp.com/avatars/${interaction.user.id}/${interaction.user.avatar}.png?size=512`,
    ]);
    expect(edits.size).toBe(0);
    attachment(
      await avatar(
        { ...interaction, user: { ...interaction.user, avatar: wireNull } },
        redis,
        download,
      ),
    );
    expect(requests[1]).toMatch(/^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/u);
  });

  test("rejects foreign guilds, bots, invalid hashes, out of range edits and opt outs before fetching", async () => {
    const { redis, download, requests, withdraw } = fixture();
    const item = invocation();
    for (const request of [
      { ...item, guildId: "142222222222222222" },
      { ...item, user: { ...item.user, bot: true } },
      { ...item, user: { ...item.user, avatar: "../../photo" } },
      invocation({ hat: true, scale: 250 }),
    ])
      expect((await avatar(request, redis, download)).files).toBeUndefined();
    withdraw();
    expect((await avatar(item, redis, download)).content).toContain("privacy");
    expect(requests).toHaveLength(0);
  });

  test("withdrawal during fetch blocks edit storage and delivery", async () => {
    const { redis, download, withdraw, edits } = fixture();
    const reply = await avatar(invocation({ hat: true }), redis, async (url, options) => {
      withdraw();
      return download(url, options);
    });
    expect(reply.files).toBeUndefined();
    expect(reply.content).toContain("privacy");
    expect(edits.size).toBe(0);
  });

  test("withdrawal while saving a hat also blocks attachment delivery", async () => {
    const { redis, download, withdraw } = fixture();
    const save = {
      ...redis,
      async set() {
        withdraw();
        return "OK" as const;
      },
    };
    const reply = await avatar(invocation({ hat: true }), save, download);
    expect(reply.files).toBeUndefined();
    expect(reply.content).toContain("privacy");
  });
});

describe("Commit Overflow avatar image sources", () => {
  test("hat edits stay with the caller and channel and can be undone offline", async () => {
    const { redis, download, requests, edits } = fixture();
    const initial = attachment(await avatar(invocation({ hat: true }), redis, download));
    const move = invocation({ x: -12, y: 27, rotation: 7, scale: -10 });
    const edited = attachment(await avatar(move, redis, download));
    expect(edited.equals(initial)).toBe(false);
    const centered = attachment(
      await avatar(invocation({ "reset-position": true }), redis, download),
    );
    expect(centered.equals(edited)).toBe(false);
    expect(centered.equals(initial)).toBe(false);
    const reset = attachment(await avatar(invocation({ reset: true }), redis, download));
    expect(reset.equals(initial)).toBe(true);
    const other = "143333333333333333";
    expect(
      (await avatar({ ...move, user: { ...move.user, id: other } }, redis, download)).files,
    ).toBeUndefined();
    expect((await avatar({ ...move, channelId: other }, redis, download)).files).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(edits.size).toBe(1);
  });

  test("rejects redirects, huge bodies and invalid PNGs", async () => {
    const { redis } = fixture();
    const headers = { "content-type": "image/png" };
    for (const response of [
      new Response("moved", { status: 302, headers }),
      new Response(Buffer.alloc(4 * 1024 * 1024 + 1), { headers }),
      new Response("not PNG", { headers }),
      new Response(await gradient(), { headers: { "content-type": "image/jpeg" } }),
      new Response(Buffer.from("89504e470d0a1a0a", "hex"), { headers }),
    ]) {
      const result = await avatar(invocation(), redis, async () => response);
      expect(result.content).toContain("couldn't make");
      expect(result.files).toBeUndefined();
    }
  });
});
