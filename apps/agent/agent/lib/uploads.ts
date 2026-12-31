/** @fileoverview Pass bounded bytes to Eve so the session owns immutable files and no signed URLs. */

import { isUtf8 } from "node:buffer";

import { Result } from "better-result";

import { discordAuth, recheckCapability } from "../../lib/access.ts";
import type { Upload } from "../../lib/attachments.ts";
import { workspaceConfig } from "../../lib/database.ts";
import type { Subject } from "../../lib/wire.ts";
import { workspaceStore } from "./sandbox/environment.ts";
import { InvalidInput } from "./sandbox/failure.ts";
import { hash, personalWorkspace, workspaceScope } from "./sandbox/operation.ts";
import { createConnection } from "./sandbox/session.ts";
import { limits } from "./sandbox/snapshot.ts";

interface RequestScope {
  workspace: boolean;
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
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/ogg", "ogg"],
  ["audio/webm", "webm"],
  ["audio/mp4", "m4a"],
  ["video/webm", "webm"],
  ["video/mp4", "mp4"],
]);

function matches(bytes: Buffer, extension: string) {
  if (extension === "png") return bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
  if (extension === "jpg") return bytes.subarray(0, 3).toString("hex") === "ffd8ff";
  if (extension === "mp3")
    return (
      bytes.subarray(0, 3).toString() === "ID3" ||
      (bytes[0] === 255 && ((bytes[1] ?? 0) & 224) === 224)
    );
  if (extension === "wav")
    return (
      bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WAVE"
    );
  if (extension === "ogg") return bytes.subarray(0, 4).toString() === "OggS";
  if (extension === "webm") return bytes.subarray(0, 4).toString("hex") === "1a45dfa3";
  if (extension === "mp4" || extension === "m4a") return bytes.subarray(4, 8).toString() === "ftyp";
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
  const files: { type: "file"; mediaType: string; filename: string; data: string }[] = [];
  if (!scope.files?.length) return { text: "", files };
  const notes: string[] = [];
  const allowed = scope.workspace && (configured ?? workspaceConfig().success);
  let budget = limits.bytes;
  for (const [index, upload] of scope.files.entries()) {
    const number = index + 1;
    const url = URL.parse(upload.url);
    const extension = formats.get(upload.mediaType);
    if (!allowed) {
      notes.push(`File ${number} unavailable without a workspace.`);
    } else if (!extension || !url || !trusted(url, upload, scope)) {
      notes.push(`File ${number} has an unsupported type or origin.`);
    } else if (!upload.size || upload.size > Math.min(budget, limits.fileBytes)) {
      notes.push(`File ${number} outside the available workspace storage budget.`);
    } else {
      const result = Result.flatten(
        await Result.tryPromise(() =>
          download(request, url, upload, extension, AbortSignal.timeout(12_000)),
        ),
      );
      if (Result.isError(result)) {
        notes.push(`File ${number} could not be retrieved or verified.`);
      } else {
        budget -= upload.size;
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

/** A reply to an open question or amendment resumes an existing turn. Only immutable paths enter the event log. */
export async function followup(op: Subject & { text: string; files?: Upload[] | undefined }) {
  if (!op.files?.length) return Result.ok(op.text);
  const auth = discordAuth(op);
  const workspace = await recheckCapability(auth, "workspace.virtual");
  const prepared = await prepareUploads({ ...op, workspace });
  if (prepared.text)
    return Result.err(new InvalidInput({ subject: "attachment", issues: [prepared.text] }));
  const files = prepared.files.map((part) => {
    const content = Buffer.from(part.data, "base64");
    return {
      path: "/workspace/.eve/attachments/" + hash(content).slice(0, 16) + "/" + part.filename,
      content,
    };
  });
  const store = workspaceStore();
  const opened = await store.open(workspaceScope(personalWorkspace(auth)), {
    version: 1,
    entries: [],
  });
  if (opened.isErr()) return Result.err(opened.error);
  const { connection } = createConnection(opened.value.snapshot, {
    reference: opened.value,
    store,
  });
  const result = await Result.tryPromise(() => connection.writeFiles({ files }));
  await connection.stop();
  return result.map(() =>
    [op.text, ...files.map((part) => "Attached file: " + part.path)].join("\n"),
  );
}
