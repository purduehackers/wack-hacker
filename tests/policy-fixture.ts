import { afterEach, beforeEach } from "bun:test";

import { discordAuth } from "../shared/access.ts";

export const pilot = {
  owner: "100000000000000001",
  parent: "100000000000000002",
  thread: "100000000000000003",
  organizer: true,
};
export const organizer = discordAuth(pilot);
export const bot = "100000000000000004";

/** Test scopes must never inherit live channels or MCP credentials. */
export function usePolicyFixture() {
  const isolated = {
    DISCORD_CHANNEL_IDS: pilot.parent,
    ORGANIZER_CHANNEL_IDS: pilot.parent,
    DISCORD_BOT_CLIENT_ID: bot,
    DISCORD_BOT_TOKEN: "",
    WACK_CHANNEL_POLICY: "{}",
    WACK_NATIVE_SANDBOX: "0",
    CMS_MCP_URL: "https://cms.example.org",
    CMS_MCP_TOKEN: "fixture",
    DISCORD_MCP_URL: "https://wack-eve-pilot.vercel.app/eve/v1/calendar",
    DISCORD_MCP_TOKEN: "a".repeat(64),
  };
  const previous = Object.keys(isolated).map((key) => [key, process.env[key]] as const);
  beforeEach(() => {
    Object.assign(process.env, isolated);
  });
  afterEach(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}
