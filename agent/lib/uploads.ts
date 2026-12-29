/** @fileoverview Pass bounded bytes to Eve so the session owns immutable files and no signed URLs. */
import { isUtf8 } from "node:buffer";

import { Result } from "better-result";
import type { MessagePart } from "eve/channels";

import type { Upload } from "../../shared/attachments.ts";
import { workspaceConfig } from "./sandbox/access.ts";
import { InvalidInput } from "./sandbox/failure.ts";

interface RequestScope {
  organizer: boolean;
  parent: string;
  thread: string;
  files?: Upload[] | undefined;
}

type Download = (url: URL, options: RequestInit) => Promise<Response>;

const formats = new Map([
  ["text/plain", "txt"],
  ["text/markdown", "md"],
  ["text/csv", "csv"],
  ["application/json", "json"],
  ["application/pdf", "pdf"],
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
]);

function matches(bytes: Buffer, extension: string) {
  if (extension === "png") return bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
  if (extension === "jpg") return bytes.subarray(0, 3).toString("hex") === "ffd8ff";
  if (extension === "pdf") return bytes.subarray(0, 5).toString() === "%PDF-";
  return !bytes.includes(0) && isUtf8(bytes);
}

function trusted(url: URL, upload: Upload, scope: RequestScope) {
  const path = /^\/attachments\/(\d+)\/(\d+)\/[^/]+$/u.exec(url.pathname);
  return (
    url.origin === "https://cdn.discordapp.com" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    (path?.[1] === scope.parent || path?.[1] === scope.thread) &&
    path[2] === upload.id &&
    !/%(?:2f|5c)/iu.test(url.pathname) &&
    ["ex", "is", "hm"].every((key) => /^[a-f\d]+$/iu.test(url.searchParams.get(key) ?? "")) &&
    Number.parseInt(url.searchParams.get("ex") ?? "", 16) * 1000 > Date.now()
  );
}

/** Enforce the declared size even when the CDN omits the length or streams compressed content. */
async function download(
  request: Download,
  url: URL,
  upload: Upload,
  extension: string,
  signal: AbortSignal,
) {
  const response = await request(url, { redirect: "error", credentials: "omit", signal });
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const invalid = () =>
    Result.err(new InvalidInput({ subject: "attachment", issues: ["Unverified content."] }));
  if (
    response.status !== 200 ||
    response.redirected ||
    type !== upload.mediaType ||
    !response.body
  ) {
    await response.body?.cancel();
    return invalid();
  }
  const bytes = Buffer.alloc(upload.size);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.byteLength > upload.size) return invalid();
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (offset !== upload.size || !matches(bytes, extension)) return invalid();
  return Result.ok(bytes.toString("base64"));
}

/** Number the files instead of passing untrusted filenames to the model or the filesystem. */
export async function prepareUploads(
  scope: RequestScope,
  request: Download = fetch,
  configured?: boolean,
) {
  const files: MessagePart<string>[] = [];
  if (!scope.files?.length) return { text: "", files };
  const notes: string[] = [];
  const allowed = scope.organizer && (configured ?? workspaceConfig().success);
  const signal = AbortSignal.timeout(6000);
  let budget = 2 * 1024 * 1024;
  let attempts = 0;
  for (const [index, upload] of scope.files.entries()) {
    const number = index + 1;
    const url = URL.parse(upload.url);
    const extension = formats.get(upload.mediaType);
    if (!allowed) {
      notes.push(`File ${number} unavailable without an organizer workspace.`);
    } else if (!extension || !url || !trusted(url, upload, scope)) {
      notes.push(`File ${number} has an unsupported type or origin.`);
    } else if (!upload.size || upload.size > Math.min(budget, 1024 * 1024) || attempts >= 4) {
      notes.push(`File ${number} outside upload limits (4 files, 1 MiB each, 2 MiB total).`);
    } else {
      attempts += 1;
      budget -= upload.size;
      const result = Result.flatten(
        await Result.tryPromise(() => download(request, url, upload, extension, signal)),
      );
      if (Result.isError(result)) {
        notes.push(`File ${number} could not be retrieved or verified.`);
      } else {
        files.push({
          type: "file",
          mediaType: upload.mediaType,
          filename: `upload-${number}.${extension}`,
          data: result.value,
        });
      }
    }
  }
  return { text: notes.join("\n"), files };
}
