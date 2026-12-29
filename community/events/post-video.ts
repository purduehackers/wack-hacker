import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result } from "better-result";

import { InvalidInput, Transient, messageOf } from "../../shared/core/errors.ts";

const FRAME_COUNT = 3;
export const MAX_VIDEO_BYTES = 32 * 1_024 * 1_024;

/** A seekable input also handles phone recordings with the MOV index at the end. */
export async function videoFrames(bytes: Uint8Array, signal: AbortSignal) {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_VIDEO_BYTES)
    return Result.err(new InvalidInput({ subject: "post video", issues: ["invalid file size"] }));
  const outcome = await Result.tryPromise({
    try: async (): Promise<Result<Uint8Array[], InvalidInput>> => {
      signal.throwIfAborted();
      const cwd = await mkdtemp(join(tmpdir(), "wack-video-"));
      try {
        await Bun.write(join(cwd, "clip"), bytes);
        signal.throwIfAborted();
        const decoder = Bun.spawn(
          [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-protocol_whitelist",
            "file",
            "-format_whitelist",
            "mov,matroska,webm,avi",
            "-threads",
            "1",
            "-max_pixels",
            "16777216",
            "-i",
            "clip",
            "-map",
            "0:v:0",
            "-an",
            "-sn",
            "-dn",
            "-filter_threads",
            "1",
            "-vf",
            "select='isnan(prev_selected_t)+gte(t-prev_selected_t,2)',scale=768:768:force_original_aspect_ratio=decrease",
            "-fps_mode",
            "vfr",
            "-frames:v",
            String(FRAME_COUNT),
            "-threads",
            "1",
            "frame%d.jpg",
          ],
          {
            cwd,
            env: { PATH: process.env.PATH },
            stdout: "ignore",
            stderr: "ignore",
            signal,
            timeout: 5000,
            killSignal: "SIGKILL",
          },
        );
        if ((await decoder.exited) !== 0)
          return Result.err(new InvalidInput({ subject: "post video", issues: ["cannot decode"] }));
        const frames: Uint8Array[] = [];
        for (let index = 1; index <= FRAME_COUNT; index++) {
          const file = Bun.file(join(cwd, `frame${index}.jpg`));
          if (!(await file.exists())) break;
          frames.push(await file.bytes());
        }
        if (frames.length === 0)
          return Result.err(
            new InvalidInput({ subject: "post video", issues: ["no video frames"] }),
          );
        return Result.ok(frames);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
    catch: (cause) =>
      new Transient({ operation: "extract video frames", detail: messageOf(cause) }),
  });
  return Result.flatten(outcome);
}
