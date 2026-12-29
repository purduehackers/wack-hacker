/** @fileoverview Only a new Redis claim authorizes a POST. Later commands verify the original slug. */
import { Result } from "better-result";

import { Transient, UpstreamError } from "../core/errors.ts";
import { claimLink, type LinkRedis, settleLink } from "../core/phack-store.ts";
import { writePhackLink, type PhackWriteResult } from "../core/phack.ts";

export interface CreateLinkOutcome {
  readonly kind: "created" | "exists" | "same" | "unverified";
  readonly slug: string;
}
export type CreateLinkError = Transient | UpstreamError;

export interface PhackLinkWriter {
  readonly create: (
    slug: string,
    destination: string,
    automatic: boolean,
    renew: () => Promise<boolean>,
  ) => Promise<Result<CreateLinkOutcome, CreateLinkError>>;
}

function unavailable() {
  return new Transient({ operation: "verify phack.rs reservation", detail: "Unconfirmed claim" });
}

function state(result: PhackWriteResult) {
  if (result.kind === "same" || result.kind === "created") return "confirmed";
  return result.kind === "unverified" ? "unknown" : "rejected";
}

/** A missing receipt must identify the original slug, even when the user asked for a random one. */
export function createPhackLinkWriter(
  token: string,
  url: string,
  redis: LinkRedis,
): PhackLinkWriter {
  const origin = url.replace(/\/$/u, "");
  return {
    async create(candidate, destination, automatic, renew) {
      const claim = await Result.tryPromise(() =>
        claimLink(redis, origin, candidate, destination, automatic),
      );
      if (Result.isError(claim)) return Result.err(unavailable());
      const { record, dispatch, matches } = claim.value;
      const { slug } = record;
      const save = (status: Parameters<typeof settleLink>[3]) =>
        Result.tryPromise(() => settleLink(redis, origin, record, status));
      const access = await Result.tryPromise(renew);
      if (Result.isError(access) || !access.value) {
        if (dispatch) await save("rejected");
        return Result.err(unavailable());
      }
      const attempt = await Result.tryPromise(() =>
        writePhackLink({
          slug,
          destination,
          dispatch,
          token,
          url,
          signal: AbortSignal.timeout(10_000),
        }),
      );
      const uncertain = { kind: "unverified", slug } as const;
      if (Result.isError(attempt)) return Result.ok(uncertain);
      const result = attempt.value;
      // A concurrent verification can confirm a write but cannot release the original reservation.
      if (dispatch || (matches && result.kind === "same")) {
        const committed = await save(state(result));
        if (Result.isError(committed) || !committed.value) return Result.ok(uncertain);
      }
      if (!("detail" in result)) return Result.ok({ kind: result.kind, slug });
      if (result.kind === "unverified" || result.status === undefined) return Result.ok(uncertain);
      return Result.err(
        new UpstreamError({ service: "phack-api", status: result.status, detail: result.detail }),
      );
    },
  };
}
