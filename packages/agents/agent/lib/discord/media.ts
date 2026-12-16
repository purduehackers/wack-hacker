/** Enforce the byte limit even when the CDN omits Content-Length. */
export async function readMediaBody(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Attachment has no body");
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    length += next.value.length;
    if (length > limit) {
      await reader.cancel();
      throw new Error(`Media exceeds ${limit} bytes`);
    }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks);
}
