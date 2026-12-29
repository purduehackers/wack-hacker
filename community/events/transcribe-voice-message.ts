/**
 * @fileoverview Transcribe Discord voice messages with Whisper.
 *
 * Split large recordings into independent Ogg Opus streams and transcribe them
 * in parallel. Mark gaps in the transcript if a chunk fails twice.
 */

import { createGroq } from "@ai-sdk/groq";
import { transcribe } from "ai";
import { Result } from "better-result";
import { MessageFlags } from "discord.js";
import type { Message } from "discord.js";

import { messageOf, Transient } from "../../shared/core/errors.ts";
import { sliceText } from "../../shared/core/text.ts";
import { defineEvent } from "../framework/events.ts";
import { splitOggOpus } from "../utils/audio.ts";

const MICROPHONE = "\u{1F399}\u{FE0F}";
const FAILED_NOTICE = "Sorry, I couldn't transcribe that audio message.";

/** Above this, split before trying. Below it, try whole and fall back. */
const CHUNK_THRESHOLD_BYTES = 24 * 1024 * 1024;
const CHUNK_TARGET_BYTES = 20 * 1024 * 1024;
const CHUNK_RETRY_DELAY_MS = 750;

/** Whisper's size complaints, which arrive as prose rather than a status. */
const TOO_LARGE_PATTERN = /\b413\b|too large|payload|exceeds|size limit|too big/i;

export interface TranscriberDeps {
  readonly apiKey: string;
}

/** Try short recordings whole, then split if Whisper reports a size limit. */
export function createTranscriber(deps: TranscriberDeps) {
  const groq = createGroq({ apiKey: deps.apiKey });

  const transcribeAudio = (audio: Uint8Array, retries = 0) =>
    Result.tryPromise(
      {
        try: async () => {
          const result = await transcribe({
            model: groq.transcription("whisper-large-v3-turbo"),
            audio,
            providerOptions: { groq: { language: "en" } },
          });
          return result.text;
        },
        catch: (cause) =>
          new Transient({ operation: "transcribe audio", detail: messageOf(cause) }),
      },
      { retry: { times: retries, delayMs: CHUNK_RETRY_DELAY_MS, backoff: "constant" } },
    );

  /** Transcribes every chunk concurrently, tolerating individual failures. */
  const chunked = async (
    buffer: Uint8Array,
  ): Promise<Result<{ text: string; partCount: number }, Transient>> => {
    const split = splitOggOpus(buffer, { targetBytes: CHUNK_TARGET_BYTES });
    if (Result.isError(split)) {
      return Result.err(new Transient({ operation: "split audio", detail: split.error.message }));
    }

    const audioSegments = split.value;
    const settled = await Promise.all(audioSegments.map((segment) => transcribeAudio(segment, 1)));
    for (const [index, part] of settled.entries()) {
      if (Result.isError(part)) {
        console.warn(`transcription chunk ${index + 1}/${audioSegments.length} failed`, part.error);
      }
    }

    if (settled.every((part) => Result.isError(part))) {
      return Result.err(
        new Transient({ operation: "transcribe audio", detail: "every chunk failed" }),
      );
    }

    const text = settled
      .map((part, index) => part.unwrapOr(`[part ${index + 1}/${audioSegments.length} failed]`))
      .join(" ")
      .trim();

    return Result.ok({ text, partCount: audioSegments.length });
  };

  return {
    transcribe: async (
      buffer: Uint8Array,
    ): Promise<Result<{ text: string; partCount: number }, Transient>> => {
      if (buffer.byteLength > CHUNK_THRESHOLD_BYTES) return chunked(buffer);

      const whole = await transcribeAudio(buffer);
      if (Result.isOk(whole)) return Result.ok({ text: whole.value, partCount: 1 });

      if (TOO_LARGE_PATTERN.test(whole.error.detail)) return chunked(buffer);
      return Result.err(whole.error);
    },
  };
}

export type Transcriber = ReturnType<typeof createTranscriber>;

/** Posts the transcript as a reply, split across messages when long. */
async function postTranscript(
  message: Message,
  text: string,
  renew: () => Promise<boolean>,
): Promise<void> {
  let body = text.trim() || FAILED_NOTICE;
  let first = true;
  while (body && (await renew())) {
    const content = sliceText(body, 2000);
    const options = { content, allowedMentions: { parse: [], repliedUser: false } };
    if (first || !message.channel.isSendable()) await message.reply(options);
    else await message.channel.send(options);
    first = false;
    body = body.slice(content.length);
  }
}

/** Acknowledge voice notes with a microphone and reply with the transcript. */
export function transcribeVoiceMessage(transcriber: Transcriber) {
  return defineEvent({
    name: "transcribe-voice-message",
    kind: "message",
    matches: (message) => message.flags.has(MessageFlags.IsVoiceMessage),
    dedupKey: (message) => message.id,
    handle: async (message, context) => {
      if (context.isBotMention) return Result.ok(undefined);
      if (!message.flags.has(MessageFlags.IsVoiceMessage)) return Result.ok(undefined);

      const audio = [...message.attachments.values()].find((a) => a.name.endsWith(".ogg"));
      if (
        !audio ||
        audio.size > 100 * 1024 * 1024 ||
        URL.parse(audio.url)?.origin !== "https://cdn.discordapp.com" ||
        !(await context.renew())
      )
        return Result.ok(undefined);

      // Immediate acknowledgement: transcription can take a while, and silence
      // reads as the bot having missed it.
      await message.react(MICROPHONE);

      const downloaded = await Result.tryPromise({
        try: async () =>
          new Uint8Array(
            await (
              await fetch(audio.url, { signal: AbortSignal.timeout(30_000), redirect: "error" })
            ).arrayBuffer(),
          ),
        catch: (cause) =>
          new Transient({
            operation: "download voice message",
            detail: messageOf(cause),
          }),
      });
      if (Result.isError(downloaded)) {
        if (await context.renew()) await message.reply(FAILED_NOTICE);
        return Result.err(downloaded.error);
      }

      const transcript = await transcriber.transcribe(downloaded.value);
      if (Result.isError(transcript)) {
        if (await context.renew()) await message.reply(FAILED_NOTICE);
        return Result.err(transcript.error);
      }

      await postTranscript(message, transcript.value.text, context.renew);
      return Result.ok(undefined);
    },
  });
}
