import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FRAME_COUNT = 3;

/** A seekable input also handles phone recordings with the MOV index at the end. */
export async function videoFrames(bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array[]> {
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
    if ((await decoder.exited) !== 0) throw new Error("Could not decode post video");
    const frames: Uint8Array[] = [];
    for (let index = 1; index <= FRAME_COUNT; index++) {
      const file = Bun.file(join(cwd, `frame${index}.jpg`));
      if (!(await file.exists())) break;
      frames.push(await file.bytes());
    }
    if (frames.length === 0) throw new Error("No video frames");
    return frames;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
