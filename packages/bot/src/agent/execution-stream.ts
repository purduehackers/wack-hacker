/**
 * @fileoverview Only Eve 0.31.3 uses this reader. Its stream is v21, with one
 * event per NDJSON line. Eve 1.x uses its own client for v27 batches and links.
 * Remove this adapter when the last retained deployment drains.
 */
import { messageOf, Transient, UpstreamError } from "@repo/shared/errors";
import { jsonCodec } from "@repo/shared/json";
import { retryResult } from "@repo/shared/result/retry";
import { Result } from "better-result";
import { z } from "zod";

import type { AgentClient, AgentError } from "./client.ts";

type Credentials = Pick<AgentClient, "baseUrl" | "streamToken">;

export interface StreamSource {
  streamAccess(address: {
    continuationKey: string;
    dispatchId: string;
  }): Promise<Result<{ client: Credentials; runtime: string }, AgentError>>;
}

interface LegacyProgress {
  readonly at: string;
  readonly text: string;
  readonly child?: { id: string; name: string };
}

const frameSchema = jsonCodec(
  z.looseObject({
    meta: z.object({ at: z.iso.datetime() }),
    type: z.string(),
  }),
);
const child = z.object({
  childSessionId: z
    .string()
    .min(1)
    .max(128)
    .refine((id) => id !== "." && id !== ".."),
  name: z.string().min(1),
  remote: z.never().optional(),
});
const actions = z.object({
  actions: z.array(
    z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("tool-call"), toolName: z.string() }),
      z.object({ kind: z.literal("load-skill") }),
      z.object({ kind: z.literal("subagent-call"), subagentName: z.string() }),
      z.object({ kind: z.literal("remote-agent-call"), remoteAgentName: z.string() }),
    ]),
  ),
});
const inline = z.object({
  subagentName: z.string(),
  event: z.object({ type: z.literal("actions.requested"), data: actions }),
});
const said = z.object({ message: z.string().min(1) });
const finished = z.object({ subagentName: z.string() });

function actionText(data: z.output<typeof actions>) {
  return data.actions
    .map((action) => {
      switch (action.kind) {
        case "tool-call":
          return action.toolName;
        case "load-skill":
          return "loading a skill";
        case "subagent-call":
          return action.subagentName;
        case "remote-agent-call":
          return action.remoteAgentName;
      }
    })
    .join(", ");
}

/** Never follow a remote URL supplied by a stream or render reasoning, inputs or output deltas. */
function summarize(frame: z.output<typeof frameSchema>, name: string): LegacyProgress {
  const at = frame.meta.at;
  switch (frame.type) {
    case "subagent.called": {
      const data = child.safeParse(frame.data).data;
      if (data)
        return {
          at,
          text: `${data.name} started`,
          child: { id: data.childSessionId, name: data.name },
        };
      break;
    }
    case "subagent.completed": {
      const data = finished.safeParse(frame.data).data;
      if (data) return { at, text: `${data.subagentName} finished` };
      break;
    }
    case "actions.requested": {
      const data = actions.safeParse(frame.data).data;
      if (data?.actions.length) return { at, text: `${name}: ${actionText(data)}` };
      break;
    }
    case "subagent.event": {
      const data = inline.safeParse(frame.data).data;
      if (data?.event.data.actions.length)
        return { at, text: `${data.subagentName}: ${actionText(data.event.data)}` };
      break;
    }
    case "message.completed": {
      const data = said.safeParse(frame.data).data;
      if (data) return { at, text: `${name}: ${data.message}` };
      break;
    }
  }
  return { at, text: "" };
}

function invalid(detail: string, status = 502) {
  return new UpstreamError({ service: "legacy Eve stream", status, detail });
}

function disconnected(cause: unknown) {
  return new Transient({ operation: "legacy Eve stream", detail: messageOf(cause) });
}

const MAX_FRAME = 2 * 1024 * 1024;
const RETRYABLE = new Set([404, 409, 425, 500, 502, 503, 504]);

/** Count every complete frame, including deltas, to resume from the exact wire cursor. */
export async function readLegacyStream(
  client: Credentials,
  id: string,
  name: string,
  signal: AbortSignal,
  publish: (line: LegacyProgress) => Promise<void>,
): Promise<Result<void, AgentError>> {
  let cursor = 0;
  async function processLine(line: string) {
    if (line.length > MAX_FRAME) return Result.err(invalid("Oversized stream frame"));
    const parsed = frameSchema.safeParse(line);
    if (!parsed.success) return Result.err(invalid("Malformed stream event"));
    cursor++;
    const event = parsed.data;
    if (event.type === "session.completed" || event.type === "session.failed")
      return Result.ok(true);
    const activity = summarize(event, name);
    if (activity.text) await publish(activity);
    return Result.ok(signal.aborted);
  }

  async function connect(): Promise<Result<void, AgentError>> {
    if (signal.aborted) return Result.ok(undefined);
    const token = await client.streamToken();
    if (Result.isError(token)) return token;
    const opened = await Result.tryPromise({
      try: () => {
        const url = new URL(`/eve/v1/session/${encodeURIComponent(id)}/stream`, client.baseUrl);
        if (cursor) url.searchParams.set("startIndex", String(cursor));
        return fetch(url, {
          signal,
          redirect: "manual",
          cache: "no-store",
          headers: {
            Authorization: `Bearer ${token.value}`,
            "x-vercel-trusted-oidc-idp-token": token.value,
          },
        });
      },
      catch: disconnected,
    });
    if (Result.isError(opened)) return opened;
    const { status, headers, body, ok } = opened.value;
    if (
      !ok ||
      !body ||
      headers.get("x-eve-stream-version") !== "21" ||
      headers.get("x-eve-stream-format") !== "ndjson" ||
      headers.get("x-eve-session-id") !== id
    ) {
      if (body) await Result.tryPromise(() => body.cancel());
      if (RETRYABLE.has(status)) return Result.err(disconnected(`HTTP ${status}`));
      return Result.err(invalid("Expected the pinned Eve v21 session", ok ? 502 : status));
    }

    const read = await Result.tryPromise({
      try: async (): Promise<Result<void, AgentError>> => {
        let pending = "";
        for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
          if (signal.aborted) return Result.ok(undefined);
          const lines = (pending + chunk).split("\n");
          pending = lines.pop() ?? "";
          if (pending.length > MAX_FRAME) return Result.err(invalid("Oversized stream frame"));
          for (const record of lines) {
            if (!record.trim()) continue;
            const consumed = await processLine(record);
            if (Result.isError(consumed)) return consumed;
            if (consumed.value) return Result.ok(undefined);
          }
        }
        return Result.err(disconnected("Stream ended before the session"));
      },
      catch: disconnected,
    });
    return Result.flatten(read);
  }
  return retryResult(connect, {
    signal,
    retry: {
      times: 5,
      shouldRetry: (error) => Transient.is(error),
      delayMs: (_, { attempt }) => 250 * 2 ** (attempt - 1),
    },
  });
}
