import { Result } from "better-result";

/** Both event endpoints can return compressed errors. Limit bytes before parsing any records. */
export async function eventFeed(response: Response, limit: number): Promise<unknown> {
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  ) {
    await response.body?.cancel();
    return {};
  }
  const bytes: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) return {};
    bytes.push(chunk);
  }
  const data = Result.try((): unknown => JSON.parse(Buffer.concat(bytes).toString("utf8")));
  return Result.isOk(data) ? data.value : {};
}
