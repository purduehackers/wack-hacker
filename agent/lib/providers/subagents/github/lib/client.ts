import { createAppAuth } from "@octokit/auth-app";
import { Result } from "better-result";
import { Octokit } from "octokit";

import { UpstreamError } from "../../../../../../shared/core/errors.ts";
import { standardFailure } from "../../../lib/policy/domain-runtime.ts";
import { redactProviderText } from "../../../lib/policy/provider-redaction.ts";
import { env } from "./constants.ts";

let client: Octokit | undefined;

/** Lazy SDK client so missing optional configuration cannot break discovery. */
export function octokit(): Octokit {
  client ??= new Octokit({
    authStrategy: createAppAuth,
    auth: {
      appId: env.GITHUB_APP_ID,
      privateKey: env.GITHUB_APP_PRIVATE_KEY,
      installationId: env.GITHUB_APP_INSTALLATION_ID,
    },
  });
  return client;
}

/** Only a 404 permits a missing-resource fallback. Preserve authorization and transport failures. */
export async function requestIfPresent<T extends { status: number }>(
  operation: string,
  request: () => Promise<T>,
) {
  const response = await Result.tryPromise({
    try: request,
    catch: (cause) => standardFailure("GitHub", cause, operation, redactProviderText),
  });
  if (
    Result.isError(response) &&
    UpstreamError.is(response.error) &&
    response.error.status === 404
  ) {
    return Result.ok(undefined);
  }
  return response;
}
