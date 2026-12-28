import { expect, test } from "bun:test";

import { z } from "zod";

import { badgeEnvironment, validateBadgeEnvironment } from "./badges.ts";

const settings = z
  .object({
    ...badgeEnvironment,
    AGENT_INGRESS_SECRET: z.string(),
    BOT_INGRESS_SECRET: z.string(),
  })
  .superRefine(validateBadgeEnvironment);

const bridge = { AGENT_INGRESS_SECRET: "a".repeat(32), BOT_INGRESS_SECRET: "b".repeat(32) };
const dedicated = "c".repeat(32);
const url = "https://badges.example.org";

test("the badge service requires a matching origin and dedicated credential when configured", () => {
  expect(settings.safeParse(bridge).success).toBe(true);
  expect(settings.safeParse({ ...bridge, BADGES_API_SECRET: dedicated }).success).toBe(false);
  for (const key of [undefined, "short", " ".repeat(40), ...Object.values(bridge)]) {
    const config = settings.safeParse({ ...bridge, BADGES_URL: url, BADGES_API_SECRET: key });
    expect(config.success).toBe(false);
  }
  expect(
    settings.safeParse({ ...bridge, BADGES_URL: url, BADGES_API_SECRET: dedicated }).data
      ?.BADGES_CHANNEL_ID,
  ).toBe("1418162647005790342");
});

test("a badge origin cannot contain credentials, paths or request parameters", () => {
  const config = { ...bridge, BADGES_API_SECRET: dedicated };
  for (const origin of [
    "http://badges.example.org",
    "https://staff@badges.example.org",
    url + "/admin",
    url + "/..",
    url + "?admin=true",
    url + "#label",
  ]) {
    expect(settings.safeParse({ ...config, BADGES_URL: origin }).success).toBe(false);
  }
});
