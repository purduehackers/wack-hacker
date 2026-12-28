import { messageOf, Transient, UpstreamError } from "@repo/shared/errors";
import { writePhackLink } from "@repo/shared/phack";
import { Result } from "better-result";

export type CreateLinkOutcome = "created" | "exists" | "same";
export type CreateLinkError = Transient | UpstreamError;

export interface PhackLinkWriter {
  readonly create: (
    slug: string,
    destination: string,
  ) => Promise<Result<CreateLinkOutcome, CreateLinkError>>;
}

/** Preserve slug conflicts as outcomes so the bot can distinguish them from service failures. */
export function createPhackLinkWriter(token: string, url: string): PhackLinkWriter {
  return {
    create: async (slug, destination) => {
      const attempt = await Result.tryPromise({
        try: () =>
          writePhackLink({
            slug,
            destination,
            token,
            url,
            signal: AbortSignal.timeout(10_000),
          }),
        catch: (cause) =>
          cause instanceof UpstreamError || cause instanceof Transient
            ? cause
            : new Transient({ operation: "create phack.rs link", detail: messageOf(cause) }),
      });
      if (Result.isError(attempt)) return Result.err(attempt.error);
      const result = attempt.value;
      if (!("detail" in result)) return Result.ok(result.kind);
      if (result.status !== undefined && result.status < 500) {
        return Result.err(
          new UpstreamError({ service: "phack-api", status: result.status, detail: result.detail }),
        );
      }
      return Result.err(
        new Transient({ operation: "create phack.rs link", detail: result.detail }),
      );
    },
  };
}
