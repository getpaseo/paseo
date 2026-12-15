import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  assembleScenesToMp4,
  buildEncodeArgs,
  encodePngStreamToMp4,
  parseProbeOutput,
  validateSceneContinuity,
  VideoFfmpegError,
  type ProbedMedia,
  type SpawnVideoProcess,
  type SpawnedVideoProcess,
} from "./ffmpeg.js";
import type { VideoBinaryPaths } from "./types.js";

const BINARIES: VideoBinaryPaths = {
  ffmpegPath: "/usr/bin/ffmpeg",
  ffprobePath: "/usr/bin/ffprobe",
};

interface SpawnCall {
  command: string;
  args: string[];
}

interface FakeProcessBehaviour {
  /** Exit with this code when stdin is ended, or on the next tick when there is no stdin. */
  exitCode?: number;
  /** Exit before any frame is written, with this code. */
  exitBeforeFrames?: number;
  /** Never exit on its own; only settles when terminated. */
  hang?: boolean;
  stderrText?: string;
}

class FakeVideoProcess extends EventEmitter implements SpawnedVideoProcess {
  readonly stdin: NodeJS.WritableStream | null;
  readonly stderr: NodeJS.ReadableStream;
  readonly written: Buffer[] = [];
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];
  readonly pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private ended = false;

  constructor(
    private readonly behaviour: FakeProcessBehaviour,
    private readonly hasStdin: boolean,
  ) {
    super();
    this.stdin = this.hasStdin
      ? ({
          write: (chunk: Buffer) => {
            if (this.behaviour.exitBeforeFrames !== undefined) {
              setImmediate(() => this.exit(this.behaviour.exitBeforeFrames as number));
              return false;
            }
            this.written.push(chunk);
            return true;
          },
          end: () => {
            this.ended = true;
            this.scheduleExit();
          },
        } as unknown as NodeJS.WritableStream)
      : null;
    const stderr = new EventEmitter() as EventEmitter & NodeJS.ReadableStream;
    this.stderr = stderr;
    const stderrText = this.behaviour.stderrText;
    if (stderrText) {
      setImmediate(() => {
        stderr.emit("data", Buffer.from(stderrText));
      });
    }
    if (!this.hasStdin && !this.behaviour.hang) {
      this.scheduleExit();
    }
  }

  private scheduleExit(): void {
    if (this.behaviour.exitCode !== undefined) {
      setImmediate(() => this.exit(this.behaviour.exitCode as number));
    }
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);
    this.exit(null, "SIGKILL");
    return true;
  }

  isEnded(): boolean {
    return this.ended;
  }

  private exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) {
      return;
    }
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("close", code, signal);
  }
}

function createSpawnRecorder(behaviour: FakeProcessBehaviour): {
  calls: SpawnCall[];
  processes: FakeVideoProcess[];
  spawnProcess: SpawnVideoProcess;
} {
  const calls: SpawnCall[] = [];
  const processes: FakeVideoProcess[] = [];
  return {
    calls,
    processes,
    spawnProcess: (command, args, options) => {
      calls.push({ command, args });
      const process = new FakeVideoProcess(behaviour, options.stdio[0] === "pipe");
      processes.push(process);
      return process;
    },
  };
}

const tempDirs: string[] = [];

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "paseo-ffmpeg-"));
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("buildEncodeArgs", () => {
  test("encodes a PNG stream at the requested frame rate into an H.264 MP4", () => {
    expect(buildEncodeArgs({ fps: 30, outPath: "/out/scene.mp4" })).toEqual([
      "-y",
      "-f",
      "image2pipe",
      "-vcodec",
      "png",
      "-framerate",
      "30",
      "-i",
      "-",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "/out/scene.mp4",
    ]);
  });
});

describe("encodePngStreamToMp4", () => {
  test("writes every frame to ffmpeg and resolves when it exits cleanly", async () => {
    const directory = tempDir();
    const outPath = join(directory, "nested", "scene.mp4");
    const recorder = createSpawnRecorder({ exitCode: 0 });
    const frames = [Buffer.from("frame-0"), Buffer.from("frame-1"), Buffer.from("frame-2")];

    await encodePngStreamToMp4(
      {
        outPath,
        fps: 30,
        writeFrames: (writeFrame) => {
          for (const frame of frames) {
            writeFrame(frame);
          }
        },
      },
      { ffmpegPath: BINARIES.ffmpegPath, spawnProcess: recorder.spawnProcess },
    );

    expect(recorder.calls).toEqual([
      {
        command: "/usr/bin/ffmpeg",
        args: buildEncodeArgs({ fps: 30, outPath }),
      },
    ]);
    expect(recorder.processes[0].written).toEqual(frames);
    expect(recorder.processes[0].isEnded()).toBe(true);
    expect(existsSync(join(directory, "nested"))).toBe(true);
  });

  test("fails the frame writer when ffmpeg exits before all frames are written", async () => {
    const directory = tempDir();
    const recorder = createSpawnRecorder({ exitBeforeFrames: 1, stderrText: "Invalid data found" });
    const written: Buffer[] = [];

    const error = await encodePngStreamToMp4(
      {
        outPath: join(directory, "scene.mp4"),
        fps: 30,
        writeFrames: async (writeFrame) => {
          for (let index = 0; index < 10; index += 1) {
            await new Promise((resolve) => setTimeout(resolve, 1));
            writeFrame(Buffer.from(`frame-${index}`));
            written.push(Buffer.from(`frame-${index}`));
          }
        },
      },
      { ffmpegPath: BINARIES.ffmpegPath, spawnProcess: recorder.spawnProcess },
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(VideoFfmpegError);
    expect((error as Error).message).toContain("ffmpeg closed before all frames were written");
    expect(written.length).toBeLessThan(10);
    // The process already exited, so there is nothing left to kill.
    expect(recorder.processes[0].killSignals).toEqual([]);
  });

  test("reports a non-zero exit with ffmpeg's stderr", async () => {
    const directory = tempDir();
    const recorder = createSpawnRecorder({ exitCode: 2, stderrText: "Unknown encoder 'libx264'" });

    const error = await encodePngStreamToMp4(
      {
        outPath: join(directory, "scene.mp4"),
        fps: 30,
        writeFrames: (writeFrame) => writeFrame(Buffer.from("frame")),
      },
      { ffmpegPath: BINARIES.ffmpegPath, spawnProcess: recorder.spawnProcess },
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(VideoFfmpegError);
    expect((error as VideoFfmpegError).stage).toBe("encode");
    expect((error as Error).message).toContain("exited with code 2");
    expect((error as Error).message).toContain("Unknown encoder 'libx264'");
  });

  test("terminates the process tree when the encode times out", async () => {
    const directory = tempDir();
    const recorder = createSpawnRecorder({ hang: true });
    const terminated: number[] = [];

    const error = await encodePngStreamToMp4(
      {
        outPath: join(directory, "scene.mp4"),
        fps: 30,
        timeoutMs: 20,
        writeFrames: () => undefined,
      },
      {
        ffmpegPath: BINARIES.ffmpegPath,
        spawnProcess: recorder.spawnProcess,
        terminateProcess: async (child) => {
          terminated.push(child.pid ?? -1);
          return "terminated";
        },
      },
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(VideoFfmpegError);
    expect((error as Error).message).toContain("timed out");
    expect(terminated).toEqual([4242]);
  });

  test("terminates ffmpeg when the caller aborts", async () => {
    const directory = tempDir();
    const recorder = createSpawnRecorder({ hang: true });
    const controller = new AbortController();
    const terminated: number[] = [];

    const pending = encodePngStreamToMp4(
      {
        outPath: join(directory, "scene.mp4"),
        fps: 30,
        signal: controller.signal,
        writeFrames: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          controller.abort();
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new Error("frame writing stopped");
        },
      },
      {
        ffmpegPath: BINARIES.ffmpegPath,
        spawnProcess: recorder.spawnProcess,
        terminateProcess: async (child) => {
          terminated.push(child.pid ?? -1);
          return "terminated";
        },
      },
    );

    const error = await pending.catch((thrown: unknown) => thrown);
    expect(terminated).toEqual([4242]);
    expect((error as Error).message).toContain("frame writing stopped");
  });
});

describe("validateSceneContinuity", () => {
  test("orders scenes by start time and rejects gaps and overlaps", () => {
    expect(() =>
      validateSceneContinuity([
        { path: "b.mp4", startMs: 1000, endMs: 2000 },
        { path: "a.mp4", startMs: 0, endMs: 1000 },
      ]),
    ).not.toThrow();
    expect(() =>
      validateSceneContinuity([
        { path: "a.mp4", startMs: 0, endMs: 1000 },
        { path: "b.mp4", startMs: 1200, endMs: 2000 },
      ]),
    ).toThrow(/leaves a gap before the previous scene ending at 1000ms/);
    expect(() =>
      validateSceneContinuity([
        { path: "a.mp4", startMs: 0, endMs: 1000 },
        { path: "b.mp4", startMs: 500, endMs: 2000 },
      ]),
    ).toThrow(/overlaps the previous scene ending at 1000ms/);
  });

  test("rejects empty lists and inverted ranges", () => {
    expect(() => validateSceneContinuity([])).toThrow(/at least one scene/);
    expect(() => validateSceneContinuity([{ path: "a.mp4", startMs: 500, endMs: 500 }])).toThrow(
      /ends at 500ms but starts at 500ms/,
    );
  });
});

describe("assembleScenesToMp4", () => {
  function probeFor(media: ProbedMedia) {
    return { probeMedia: async () => media };
  }

  const MATCHING_MEDIA: ProbedMedia = {
    width: 1080,
    height: 1920,
    fps: 30,
    durationMs: 1000,
    hasAudio: false,
  };

  test("concatenates matching scenes with the concat demuxer and writes a manifest", async () => {
    const directory = tempDir();
    const outPath = join(directory, "final.mp4");
    const recorder = createSpawnRecorder({ exitCode: 0 });

    const result = await assembleScenesToMp4({
      scenes: [
        { path: join(directory, "a.mp4"), startMs: 0, endMs: 1000 },
        { path: join(directory, "b.mp4"), startMs: 1000, endMs: 2000 },
      ],
      outPath,
      width: 1080,
      height: 1920,
      fps: 30,
      binaryPaths: BINARIES,
      probe: probeFor(MATCHING_MEDIA),
      spawnProcess: recorder.spawnProcess,
    });

    const listPath = `${outPath}.concat.txt`;
    expect(recorder.calls[0].args).toEqual([
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      listPath,
      "-c",
      "copy",
      outPath,
    ]);
    expect(readFileSync(listPath, "utf8")).toBe(
      `file '${join(directory, "a.mp4")}'\nfile '${join(directory, "b.mp4")}'\n`,
    );
    expect(result).toEqual({ outPath, manifestPath: `${outPath}.manifest.json`, durationMs: 2000 });
    expect(JSON.parse(readFileSync(`${outPath}.manifest.json`, "utf8"))).toEqual({
      outPath,
      width: 1080,
      height: 1920,
      fps: 30,
      durationMs: 2000,
      scenes: [
        { path: join(directory, "a.mp4"), startMs: 0, endMs: 1000 },
        { path: join(directory, "b.mp4"), startMs: 1000, endMs: 2000 },
      ],
      audio: [],
    });
  });

  test("normalises mismatched scenes with a filter graph and mixes delayed audio", async () => {
    const directory = tempDir();
    const outPath = join(directory, "final.mp4");
    const recorder = createSpawnRecorder({ exitCode: 0 });

    await assembleScenesToMp4({
      scenes: [{ path: join(directory, "a.mp4"), startMs: 0, endMs: 1000 }],
      outPath,
      width: 1080,
      height: 1920,
      fps: 30,
      audio: [{ path: join(directory, "music.mp3"), startMs: 250, volume: 0.5 }],
      binaryPaths: BINARIES,
      probe: probeFor({ ...MATCHING_MEDIA, width: 720 }),
      spawnProcess: recorder.spawnProcess,
    });

    const args = recorder.calls[0].args;
    expect(args.slice(0, 4)).toEqual(["-y", "-i", join(directory, "a.mp4"), "-i"]);
    const filter = args[args.indexOf("-filter_complex") + 1];
    expect(filter).toBe(
      "[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,fps=30,setsar=1[v0];" +
        "[v0]concat=n=1:v=1:a=0[vout];[1:a]adelay=250|250,volume=0.5[a0];[a0]amix=inputs=1:duration=longest[aout]",
    );
    expect(args).toContain("-map");
    expect(args.slice(args.indexOf("-map"))).toEqual([
      "-map",
      "[vout]",
      "-map",
      "[aout]",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-r",
      "30",
      "-movflags",
      "+faststart",
      outPath,
    ]);
  });

  test("maps subtitles as mov_text when a subtitle file is supplied", async () => {
    const directory = tempDir();
    const recorder = createSpawnRecorder({ exitCode: 0 });
    await assembleScenesToMp4({
      scenes: [{ path: join(directory, "a.mp4"), startMs: 0, endMs: 1000 }],
      outPath: join(directory, "final.mp4"),
      width: 1080,
      height: 1920,
      fps: 30,
      subtitlesPath: join(directory, "captions.srt"),
      binaryPaths: BINARIES,
      probe: probeFor(MATCHING_MEDIA),
      spawnProcess: recorder.spawnProcess,
    });
    const args = recorder.calls[0].args;
    expect(args.slice(args.indexOf("-map"), args.indexOf("-map") + 4)).toEqual([
      "-map",
      "[vout]",
      "-map",
      "1:s:0",
    ]);
    expect(args).toContain("mov_text");
  });

  test("rejects discontinuous scenes before spawning ffmpeg", async () => {
    const directory = tempDir();
    const recorder = createSpawnRecorder({ exitCode: 0 });
    await expect(
      assembleScenesToMp4({
        scenes: [
          { path: join(directory, "a.mp4"), startMs: 0, endMs: 1000 },
          { path: join(directory, "b.mp4"), startMs: 1500, endMs: 2000 },
        ],
        outPath: join(directory, "final.mp4"),
        width: 1080,
        height: 1920,
        fps: 30,
        binaryPaths: BINARIES,
        probe: probeFor(MATCHING_MEDIA),
        spawnProcess: recorder.spawnProcess,
      }),
    ).rejects.toThrow(/leaves a gap/);
    expect(recorder.calls).toEqual([]);
  });

  test("surfaces ffmpeg stderr when assembly fails", async () => {
    const directory = tempDir();
    const recorder = createSpawnRecorder({ exitCode: 1, stderrText: "concat: file not found" });
    const error = await assembleScenesToMp4({
      scenes: [{ path: join(directory, "a.mp4"), startMs: 0, endMs: 1000 }],
      outPath: join(directory, "final.mp4"),
      width: 1080,
      height: 1920,
      fps: 30,
      binaryPaths: BINARIES,
      probe: probeFor(MATCHING_MEDIA),
      spawnProcess: recorder.spawnProcess,
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(VideoFfmpegError);
    expect((error as Error).message).toContain("concat: file not found");
  });
});

describe("parseProbeOutput", () => {
  test("reads the first video stream's size, frame rate, and duration", () => {
    const probeJson = JSON.stringify({
      streams: [
        { codec_type: "audio", duration: "2.0" },
        {
          codec_type: "video",
          width: 1080,
          height: 1920,
          r_frame_rate: "30/1",
          avg_frame_rate: "30/1",
        },
      ],
      format: { duration: "2.0" },
    });
    expect(parseProbeOutput(probeJson)).toEqual({
      width: 1080,
      height: 1920,
      fps: 30,
      durationMs: 2000,
      hasAudio: true,
    });
  });

  test("fails when there is no video stream", () => {
    expect(() => parseProbeOutput(JSON.stringify({ streams: [] }))).toThrow(/no video stream/);
  });
});

void writeFileSync;
