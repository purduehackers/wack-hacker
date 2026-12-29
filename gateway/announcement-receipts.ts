/** @fileoverview Bind a nonce-bearing Discord create event to one reserved announcement.
 * Discord can omit the nonce when fetching history. Only a verified event supplies the missing link.
 */
import { createHash } from "node:crypto";

import { Result } from "better-result";
import { Events, MessageType, type Client, type Message } from "discord.js";
import { z } from "zod";

import { guildId } from "../shared/access.ts";
import { channelPolicy, discordId, organizerDestination } from "../shared/policy.ts";
import type { GatewayDrain } from "./index.ts";
import type { Ledger } from "./ledger.ts";

type Reader = Pick<Ledger, "read">;
type Writer = Pick<Ledger, "read" | "cas">;
interface Witness {
  reader: Reader;
  writer?: Writer;
}

const clients = new WeakMap<Client<true>, Witness>();
const eventWindow = 60_000;
const retention = 86_400;
const nonce = z.string().regex(/^e[a-f0-9]{24}$/u);
const binding = z.strictObject({
  action: z.hash("sha256"),
  author: discordId,
  parent: discordId,
  digest: z.hash("sha256"),
  reserved: z.int().positive(),
});
const pending = binding.extend({ state: z.literal("reserved") });
const observed = binding.extend({
  state: z.literal("observed"),
  messageId: discordId,
  received: z.int().positive(),
});
const record = z.discriminatedUnion("state", [pending, observed]);

/** Discord allows at most 25 characters. Retain the full operation identity in the fenced row. */
export function announcementNonce(id: string) {
  return "e" + id.slice(0, 24);
}

function digest(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

function key(value: string) {
  return "announcement:" + value;
}

function parse(raw: string) {
  const value = Result.try((): unknown => JSON.parse(raw));
  return record.safeParse(Result.isOk(value) ? value.value : false).data;
}

/** A fresh client may inspect existing evidence without acquiring the writer lease or issuing a send. */
export function bindAnnouncementReader(client: Client<true>, reader: Reader) {
  if (!clients.has(client)) clients.set(client, { reader });
}

/** The writer registers the nonce after the SQL claim and before its final permission check. */
export async function reserveAnnouncement(
  client: Client<true>,
  parent: string,
  content: string,
  id: string,
) {
  const witness = clients.get(client);
  if (!witness) return true;
  const info = pending.safeParse({
    state: "reserved",
    action: id,
    author: client.user.id,
    parent,
    digest: digest(content),
    reserved: Date.now(),
  }).data;
  if (!info || !witness.writer) return false;
  return witness.writer.cas(
    key(announcementNonce(id)),
    undefined,
    JSON.stringify(info),
    eventWindow / 1000,
  );
}

function matchEvent(client: Client<true>, post: Message) {
  return (
    post.client === client &&
    post.guildId === guildId &&
    post.type === MessageType.Default &&
    !post.partial &&
    post.author.bot &&
    post.author.id === client.user.id &&
    client.user.id === process.env.DISCORD_BOT_CLIENT_ID &&
    post.webhookId == undefined &&
    post.editedTimestamp == undefined &&
    !post.reference &&
    Number.isSafeInteger(post.createdTimestamp) &&
    discordId.safeParse(post.id).success &&
    organizerDestination(post.channelId) &&
    channelPolicy(post.channelId, undefined, true).capabilities.includes("organization.write")
  );
}

/** A replay can never overwrite a previously witnessed ID or extend its retention. */
async function witnessEvent(ledger: Writer, post: Message, value: string) {
  // discord.js mutates cached messages. Copy the evidence before the Redis lookup.
  const { id: messageId, channelId, createdTimestamp } = post;
  const authorId = post.author.id;
  const hash = digest(post.content);
  const received = Date.now();
  const slot = key(value);
  const raw = await ledger.read(slot);
  if (!raw) return;
  const info = parse(raw);
  if (
    !info ||
    info.state !== "reserved" ||
    announcementNonce(info.action) !== value ||
    info.author !== authorId ||
    info.parent !== channelId ||
    info.digest !== hash ||
    received < info.reserved ||
    received - info.reserved > eventWindow ||
    createdTimestamp < info.reserved - 5000 ||
    createdTimestamp > received + 5000
  )
    return;
  await ledger.cas(
    slot,
    raw,
    JSON.stringify({ ...info, state: "observed", messageId, received }),
    retention,
  );
}

/** The gateway stores only IDs, timestamps and a digest of the message. */
export function watchAnnouncements(
  client: Client<true>,
  ledger: Writer,
  tasks: Pick<GatewayDrain, "track">,
) {
  if (clients.has(client)) return;
  clients.set(client, { reader: ledger, writer: ledger });
  client.on(Events.MessageCreate, (post) => {
    if (!post.nonce || post.author?.id !== client.user.id) return;
    const value = nonce.safeParse(post.nonce).data;
    if (value && matchEvent(client, post))
      void tasks.track(() => witnessEvent(ledger, post, value));
  });
}

/** A matching persisted ID is a lookup hint. Fetch the live message and verify it independently. */
export async function observedAnnouncement(
  client: Client<true>,
  parent: string,
  content: string,
  id: string,
) {
  const witness = clients.get(client);
  if (!witness) return {};
  const slot = key(announcementNonce(id));
  const lookup = async () => {
    const raw = await witness.reader.read(slot);
    return raw && parse(raw);
  };
  let info = await lookup();
  // A lost HTTP response can race the websocket dispatch. Give that event one bounded chance.
  if (
    info &&
    info.state === "reserved" &&
    witness.writer &&
    Date.now() - info.reserved < eventWindow
  ) {
    await Bun.sleep(750);
    info = await lookup();
  }
  if (
    !info ||
    info.state !== "observed" ||
    info.action !== id ||
    info.parent !== parent ||
    info.author !== client.user.id ||
    info.digest !== digest(content) ||
    info.received < info.reserved ||
    info.received - info.reserved > eventWindow ||
    info.received > Date.now() + 5000 ||
    Date.now() - info.received > retention * 1000
  )
    return {};
  return { messageId: info.messageId };
}
