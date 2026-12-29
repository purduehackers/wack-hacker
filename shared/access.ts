import type { DynamicContext } from "eve/connections";
import type { SessionAuthContext } from "eve/context";

export const guildId = "772576325897945119";

/** Only the authenticated Discord channel sets the organizer claim. */
export function canUseTools(auth: SessionAuthContext | null | undefined): boolean {
  return (
    auth?.authenticator === "discord" &&
    auth.principalType === "user" &&
    /^[1-9]\d{16,19}$/u.test(auth.principalId) &&
    (auth.principalId.length < 20 || auth.principalId <= "18446744073709551615") &&
    auth.attributes.guildId === guildId &&
    auth.attributes.organizer === "true"
  );
}

/** A second speaker cannot borrow the requester's access. */
export function canUseConnections(auth: DynamicContext["session"]["auth"]): boolean {
  return canUseTools(auth.current) && (auth.steeredBy ?? []).every(canUseTools);
}

/** Keep credentials out of endpoints. Local fixtures use a loopback server. */
export function isConnectionUrl(value: string | undefined): value is string {
  const url = URL.parse(value ?? "");
  if (!url || url.username || url.password || url.search || url.hash) return false;
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && url.hostname === "127.0.0.1" && !process.env.VERCEL)
  );
}
