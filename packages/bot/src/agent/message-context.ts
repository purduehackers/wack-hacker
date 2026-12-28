import { messageOf, Transient } from "@repo/shared/errors";
import { sliceText } from "@repo/shared/text";
import { MAX_ATTACHMENTS, MAX_CONTENT_CHARS, type MessagePayload } from "@repo/shared/wire";
import { Result } from "better-result";
import type { Attachment, Message } from "discord.js";

type ReplyTo = NonNullable<MessagePayload["replyTo"]>;
type ReplyLink = Pick<NonNullable<ReplyTo["snapshot"]>, "replyTo">;

type ReplyMessage = Pick<Message, "id" | "channelId" | "content" | "createdAt"> & {
  readonly attachments: ReadonlyMap<
    string,
    Pick<Attachment, "url" | "name" | "size" | "contentType">
  >;
  readonly author: Pick<Message["author"], "id" | "globalName" | "username" | "bot">;
  readonly reference?: Message["reference"];
};

interface ReplySource extends Pick<ReplyMessage, "channelId" | "reference"> {
  readonly channel: {
    readonly messages: { fetch(messageId: string): Promise<ReplyMessage> };
  };
}

/** Keep attachment metadata in Discord order up to the wire limit. */
export function attachmentsOf(
  message: Pick<ReplyMessage, "attachments">,
): NonNullable<MessagePayload["attachments"]> {
  return [...message.attachments.values()].slice(0, MAX_ATTACHMENTS).map((attachment) => {
    const contentType = attachment.contentType ?? undefined;
    const metadata = {
      url: attachment.url,
      filename: attachment.name,
      size: attachment.size,
    };
    return contentType === undefined ? metadata : { ...metadata, contentType };
  });
}

function replyLink(message: Pick<ReplySource, "reference" | "channelId">): ReplyLink {
  const reference = message.reference;
  if (reference?.messageId === undefined) return {};
  return {
    replyTo: {
      messageId: reference.messageId,
      channelId: reference.channelId ?? message.channelId,
    },
  };
}

/** Fetch only the explicit reply target. Keep its IDs if Discord cannot supply a snapshot. */
export async function fetchReplyTo(message: ReplySource): Promise<ReplyTo | undefined> {
  const { replyTo: reference } = replyLink(message);
  if (reference === undefined || reference.channelId !== message.channelId) return reference;

  const result = await Result.tryPromise({
    try: async () => {
      const target = await message.channel.messages.fetch(reference.messageId);
      if (target.id !== reference.messageId || target.channelId !== reference.channelId)
        return reference;
      return {
        ...reference,
        snapshot: {
          authorId: target.author.id,
          authorName: target.author.globalName ?? target.author.username,
          isBot: target.author.bot,
          createdAt: target.createdAt.toISOString(),
          content: sliceText(target.content, MAX_CONTENT_CHARS),
          truncated: target.content.length > MAX_CONTENT_CHARS,
          attachments: attachmentsOf(target),
          ...replyLink(target),
        },
      };
    },
    catch: (cause) =>
      new Transient({ operation: "discord.fetchReplyTo", detail: messageOf(cause) }),
  });
  return result.unwrapOr(reference);
}
