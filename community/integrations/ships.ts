/**
 * @fileoverview Mirror Discord posts to the public ship gallery.
 *
 * The gallery downloads media from source URLs and deduplicates creates by
 * `messageId`. A gateway replay can safely send the same metadata again.
 */

import { Result } from "better-result";
import { z } from "zod";

import {
  Forbidden,
  InvalidInput,
  messageOf,
  RateLimited,
  Transient,
  UpstreamError,
} from "../../shared/core/errors.ts";
import { retryResult, upstreamRetry } from "../core/result/retry.ts";

const SHIPS_URL = "https://ships.purduehackers.com";

export interface ShipAttachmentInput {
  readonly sourceUrl: string;
  readonly type: string;
  readonly filename: string;
  readonly width?: number;
  readonly height?: number;
}

export interface CreateShipInput {
  readonly userId: string;
  readonly username: string;
  readonly avatarUrl: string;
  readonly messageId: string;
  readonly title: string | undefined;
  readonly content: string;
  readonly attachments: readonly ShipAttachmentInput[];
}

export type ShipsError = Forbidden | InvalidInput | RateLimited | Transient | UpstreamError;

/** The gallery may add fields without changing the bot's public result. */
const createResponseSchema = z
  .looseObject({
    id: z.union([z.string(), z.number()]).transform(String),
    alreadyExists: z.boolean().default(false),
  })
  .transform(({ id, alreadyExists }) => ({ id, alreadyExists }) as const);

const deleteResponseSchema = z
  .looseObject({
    ok: z.boolean().default(false),
    id: z.string().optional(),
    attachmentsRemoved: z.number().default(0),
  })
  .transform(
    ({ ok, id, attachmentsRemoved }) => ({ deleted: ok, id, attachmentsRemoved }) as const,
  );

export type CreateShipResult = z.output<typeof createResponseSchema>;
export type DeleteShipResult = z.output<typeof deleteResponseSchema>;

export interface ShipsDeps {
  readonly apiKey: string;
}

function classify(status: number, detail: string): ShipsError {
  if (status === 429) return new RateLimited({ service: "ships", retryAfterMs: 1_000 });
  if (status >= 500) return new Transient({ operation: "ships request", detail });
  return new UpstreamError({ service: "ships", status, detail });
}

/** Preserve known service errors and retry transport faults. */
function toShipsError(operation: string) {
  return (cause: unknown): ShipsError =>
    cause instanceof InvalidInput ||
    cause instanceof RateLimited ||
    cause instanceof Transient ||
    cause instanceof UpstreamError
      ? cause
      : new Transient({
          operation,
          detail: messageOf(cause),
        });
}

async function readShipResponse<S extends z.ZodType>(
  response: Response,
  schema: S,
  action: "create" | "delete",
): Promise<Result<z.output<S>, ShipsError>> {
  const onFailure = toShipsError(`${action} ship`);
  if (!response.ok) {
    const text = await Result.tryPromise({ try: () => response.text(), catch: onFailure });
    const detail = Result.isOk(text) ? text.value.slice(0, 200) : "";
    return Result.err(classify(response.status, detail));
  }

  const body = await Result.tryPromise({ try: () => response.json(), catch: onFailure });
  if (Result.isError(body)) return Result.err(body.error);
  const parsed = schema.safeParse(body.value);
  if (parsed.success) return Result.ok(parsed.data);
  return Result.err(
    new InvalidInput({
      subject: `ships ${action} response`,
      issues: parsed.error.issues.map(({ message, path }) =>
        path.length === 0 ? message : `${path.join(".")}: ${message}`,
      ),
    }),
  );
}

/** Use message IDs to make both creation and removal safe to retry. */
export function createShipsClient(deps: ShipsDeps) {
  const headers = {
    Authorization: `Bearer ${deps.apiKey}`,
    "Content-Type": "application/json",
  };

  return {
    createShip: (
      input: CreateShipInput,
      allowed: () => Promise<boolean>,
    ): Promise<Result<CreateShipResult, ShipsError>> =>
      retryResult(async () => {
        if (!(await allowed()))
          return Result.err(
            new Forbidden({
              subject: "ship gallery",
              required: "current access",
              actual: "unverified",
            }),
          );
        const sent = await Result.tryPromise({
          try: () =>
            fetch(`${SHIPS_URL}/api/ships`, {
              method: "POST",
              headers,
              redirect: "error",
              signal: AbortSignal.timeout(12_000),
              body: JSON.stringify(input),
            }),
          catch: toShipsError("create ship"),
        });
        if (Result.isError(sent)) return Result.err(sent.error);
        return readShipResponse(sent.value, createResponseSchema, "create");
      }, upstreamRetry),

    /**
     * Discord also sends deletion events for messages without a gallery post.
     * A 404 therefore means there was nothing to remove.
     */
    deleteShipByMessageId: (
      messageId: string,
      allowed: () => Promise<boolean>,
    ): Promise<Result<DeleteShipResult, ShipsError>> =>
      retryResult(async () => {
        if (!(await allowed()))
          return Result.err(
            new Forbidden({
              subject: "ship gallery",
              required: "current access",
              actual: "unverified",
            }),
          );
        const sent = await Result.tryPromise({
          try: () =>
            fetch(`${SHIPS_URL}/api/ships/${encodeURIComponent(messageId)}`, {
              method: "DELETE",
              headers,
              redirect: "error",
              signal: AbortSignal.timeout(12_000),
            }),
          catch: toShipsError("delete ship"),
        });
        if (Result.isError(sent)) return Result.err(sent.error);
        if (sent.value.status === 404) {
          return Result.ok({ deleted: false, id: undefined, attachmentsRemoved: 0 });
        }
        return readShipResponse(sent.value, deleteResponseSchema, "delete");
      }, upstreamRetry),
  };
}

export type ShipsClient = ReturnType<typeof createShipsClient>;
