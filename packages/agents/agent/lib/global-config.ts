/** Read the organizer roster using either Global Config or legacy Edge Config URLs. */

import { UpstreamError } from "@repo/shared/errors";
import { Result } from "better-result";
import { json, z } from "zod";

const SERVICE = "Global Config";
const globalConfigItemsSchema = z.record(z.string(), json());

function configError(status: number, detail: string): UpstreamError {
  return new UpstreamError({ service: SERVICE, status, detail });
}

/** Send the token only in the Authorization header. */
function parseGlobalConfigConnection(connectionString: string) {
  const url = URL.parse(connectionString);
  const token = url?.searchParams.get("token");
  if (url?.protocol !== "https:" || !token || !url.pathname.split("/").some(Boolean)) {
    return Result.err(configError(503, "connection is not configured correctly"));
  }

  const version = url.searchParams.get("version") ?? "1";
  const baseUrl = `${url.origin}${url.pathname.replace(/\/$/u, "")}`;
  return Result.ok({
    endpoint: `${baseUrl}/items?version=${encodeURIComponent(version)}`,
    authorization: `Bearer ${token}`,
  });
}

/** Check the connection format without contacting Vercel. */
export function isGlobalConfigConnectionConfigured(connectionString: string): boolean {
  return Result.isOk(parseGlobalConfigConnection(connectionString));
}

/** Keep credentials and raw roster data out of errors that tools may display. */
export async function readGlobalConfigItems(
  connectionString: string,
): Promise<Result<z.output<typeof globalConfigItemsSchema>, UpstreamError>> {
  const connection = parseGlobalConfigConnection(connectionString);
  if (Result.isError(connection)) return connection;

  const response = await Result.tryPromise({
    try: () =>
      fetch(connection.value.endpoint, {
        headers: { Authorization: connection.value.authorization },
      }),
    catch: () => configError(502, "organizer roster request failed"),
  });
  if (Result.isError(response)) return response;
  if (!response.value.ok) {
    return Result.err(configError(response.value.status, "organizer roster request failed"));
  }

  const body = await Result.tryPromise({
    try: () => response.value.json(),
    catch: () => configError(502, "organizer roster response was invalid"),
  });
  if (Result.isError(body)) return body;
  const parsed = globalConfigItemsSchema.safeParse(body.value);
  return parsed.success
    ? Result.ok(parsed.data)
    : Result.err(configError(502, "organizer roster response was invalid"));
}
