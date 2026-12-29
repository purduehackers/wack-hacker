/**
 * Discord snowflakes for the Purdue Hackers guild.
 *
 * The bot serves one guild and uses these IDs directly. Update the ID here
 * whenever an organizer replaces a role or channel.
 */
export const DISCORD_GUILD_ID = "772576325897945119";

export const DISCORD_IDS = {
  roles: {
    ADMIN: "1344066433172373656",
    BADGER: "1417971030428877011",
    HACK_BISHOP: "1468459091604279450",
    COMMIT_OVERFLOW: "1581168372442206311",
    ORGANIZER: "1012751663322382438",
    /** The `praise` command grants this role to unlock ship and checkpoint celebrations. */
    WACKY: "1419119560627458129",
    /** Pinged by the weekly hack-night announcement. */
    HACK_NIGHT_PING: "1348025087894355979",
  },
  channels: {
    COMMIT_OVERFLOW: "1581759908079214844",
    /** Ships need a URL or attachment and at least six explanation words. */
    SHIP: "904896819165814794",
    /** New public YouTube, blog, and Instagram posts. */
    SOCIALS: "1416915165609463888",
    CHECKPOINTS: "1052236377338683514",
    HACK_NIGHT: "1020777328172859412",
    /**
     * Organizers only. Where `anti-spam` reports a suspected spree, which is why
     * that alert may link messages from channels the wider guild cannot read.
     */
    COMMUNITY: "938671895430180865",
  },
  categories: {
    /**
     * The dashboard checks this set for each message and skips all
     * channels in these categories.
     */
    INTERNAL: new Set([
      "809620177347411998",
      "1290013838955249734",
      "1082077318329143336",
      "938975633885782037",
    ]),
  },
} as const;

/** Devver and production run independent deployments of the same community bot. */
export const devverId = "1587315053214965762";
export const wackHackerId = "1115068381649961060";
