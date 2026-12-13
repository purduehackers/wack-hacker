/**
 * Discord snowflakes for the Purdue Hackers guild.
 *
 * The bot serves exactly one guild, so these are compile-time constants rather
 * than configuration. If a role or channel is recreated upstream, change it
 * here — there is no runtime lookup to fall back on.
 *
 * Deliberately *not* carried over from the prior implementation: the
 * `WELCOMERS` role, the `LOUNGE` and `INTRO` channels, and the `SIGHORSE`
 * category. All four were unreferenced there — vestiges of removed features —
 * and porting them would imply behaviour that does not exist.
 */
export const DISCORD_GUILD_ID = "772576325897945119";

export const DISCORD_IDS = {
  roles: {
    ADMIN: "1344066433172373656",
    HACK_BISHOP: "1468459091604279450",
    COMMIT_OVERFLOW: "1581168372442206311",
    ORGANIZER: "1012751663322382438",
    /** Granted by `praise`; unlocks ship and checkpoint celebration replies. */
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
    /** Every audited agent action is mirrored here, one embed per decision. */
    AGENT_AUDIT: "1537154519182344302",
    HACK_NIGHT: "1020777328172859412",
    /**
     * Organizers only. Where `anti-spam` reports a suspected spree, which is why
     * that alert may link messages from channels the wider guild cannot read.
     */
    COMMUNITY: "938671895430180865",
  },
  categories: {
    /**
     * Messages under these categories are never mirrored to the public
     * dashboard. A `Set` because the dashboard handler tests membership on
     * every message.
     */
    INTERNAL: new Set([
      "809620177347411998",
      "1290013838955249734",
      "1082077318329143336",
      "938975633885782037",
    ]),
  },
} as const;
