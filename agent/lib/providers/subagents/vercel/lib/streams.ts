import { Result } from "better-result";
import { json, z } from "zod";

/** @fileoverview Read the JSON Lines endpoints that the Vercel SDK omits. */
import { RateLimited, Transient, UpstreamError } from "../../../../../../shared/core/errors.ts";
import { jsonCodec } from "../../../../../../shared/core/json.ts";
import { apiToken } from "./client.ts";
import { VERCEL_TEAM_ID } from "./constants.ts";

type StreamRequest =
  | { kind: "charges"; from: string; to: string }
  | { kind: "commitments"; limit?: number }
  | { kind: "logs"; sandbox_id: string; command_id: string };

const lineSchemas = {
  charges: jsonCodec(
    z.object({ BilledCost: z.number(), BillingCurrency: z.string() }).catchall(json()),
  ),
  commitments: jsonCodec(z.object({ ContractCommitmentId: z.string() }).catchall(json())),
  logs: jsonCodec(z.object({ stream: z.enum(["stdout", "stderr"]), data: z.string() })),
};

function streamUrl(request: StreamRequest): string {
  const query = new URLSearchParams({ teamId: VERCEL_TEAM_ID });
  switch (request.kind) {
    case "charges":
      query.set("from", request.from);
      query.set("to", request.to);
      return `https://api.vercel.com/v1/billing/charges?${query.toString()}`;
    case "commitments":
      return `https://api.vercel.com/v1/billing/contract-commitments?${query.toString()}`;
    case "logs":
      return `https://api.vercel.com/v2/sandboxes/sessions/${encodeURIComponent(request.sandbox_id)}/cmd/${encodeURIComponent(request.command_id)}/logs?${query.toString()}`;
  }
}

function invalidStream(detail: string) {
  return new UpstreamError({ service: "Vercel", status: 502, detail });
}

/** Reject oversized responses instead of reporting a partial bill as a complete one. */
async function readRows(body: ReadableStream<Uint8Array>, request: StreamRequest) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) return Result.err(invalidStream("Response exceeded 1 MiB"));
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const parsed = lineSchemas[request.kind].safeParse(line);
    if (!parsed.success) return Result.err(invalidStream(`Invalid ${request.kind} row`));
    rows.push(parsed.data);
    if (request.kind === "commitments" && rows.length === request.limit) break;
  }
  return Result.ok(JSON.stringify(rows));
}

/** Keep the team scope and authorization header fixed for all three streaming reads. */
export async function readVercelStream(request: StreamRequest) {
  const operation = `Vercel ${request.kind}`;
  const response = await Result.tryPromise({
    try: () =>
      fetch(streamUrl(request), {
        headers: {
          Authorization: `Bearer ${apiToken()}`,
          Accept: request.kind === "logs" ? "application/x-ndjson" : "application/jsonl",
        },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      }),
    catch: () => new Transient({ operation, detail: "Network request failed" }),
  });
  if (Result.isError(response)) return response;
  const { body, status, ok } = response.value;
  if (!ok) {
    if (body) await Result.tryPromise(() => body.cancel());
    if (status === 429)
      return Result.err(new RateLimited({ service: "Vercel", retryAfterMs: 1000 }));
    if (status >= 500) return Result.err(new Transient({ operation, detail: `HTTP ${status}` }));
    return Result.err(
      new UpstreamError({ service: "Vercel", status, detail: `${operation} request failed` }),
    );
  }
  if (!body) return Result.err(invalidStream("Missing response body"));
  const rows = await Result.tryPromise({
    try: () => readRows(body, request),
    catch: () => new Transient({ operation, detail: "Response stream interrupted" }),
  });
  return Result.isError(rows) ? rows : rows.value;
}
