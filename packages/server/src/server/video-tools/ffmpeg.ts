import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { execCommand } from "../../utils/spawn.js";
import { terminateWithTreeKill } from "../../utils/tree-kill.js";
import type {
  VideoAssembleAudioTrack,
  VideoAssembleOptions,
  VideoAssembleResult,
  VideoAssembleScene,
  VideoBinaryPaths,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 540_000;
const STDERR_LIMIT = 16_384;

export class VideoFfmpegError extends Error {
  constructor(
    readonly stage: "probe" | "encode" | "assemble",
    message: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "VideoFfmpegError";
  }
}

export interface ProbedMedia {
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  hasAudio: boolean;
}

export interface VideoFfmpegProbe {
  /** Returns the media stream summary for a file; throws when ffprobe fails. */
  probeMedia(path: string): Promise<ProbedMedia>;
}

type StdioMode = "pipe" | "ignore";

export interface SpawnedVideoProcess {
  stdin: NodeJS.WritableStream | null;
  stderr: NodeJS.ReadableStream | null;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
}

export type SpawnVideoProcess = (
  command: string,
  args: string[],
  options: { stdio: [StdioMode, StdioMode, StdioMode] },
) => SpawnedVideoProcess;

/** `process.kill()` accepts a negative pid, so a process-group owner can be signalled directly. */
export interface VideoProcessHandle {
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type TerminateVideoProcess = (
  child: VideoProcessHandle,
  options: { gracefulTimeoutMs: number },
) => Promise<unknown>;

export interface EncodePngStreamOptions {
  outPath: string;
  fps: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  writeFrames: (writeFrame: (frame: Buffer) => void) => Promise<void> | void;
  onSpawn?: (child: SpawnedVideoProcess) => void;
}

export interface EncodePngStreamDependencies {
  ffmpegPath: string;
  spawnProcess?: SpawnVideoProcess;
  terminateProcess?: TerminateVideoProcess;
}

export interface AssembleScenesOptions extends VideoAssembleOptions {
  probe: VideoFfmpegProbe;
  spawnProcess?: SpawnVideoProcess;
  terminateProcess?: TerminateVideoProcess;
}

export function createFfmpegProbe(binaryPaths: VideoBinaryPaths): VideoFfmpegProbe {
  return {
    async probeMedia(path: string): Promise<ProbedMedia> {
      const { stdout } = await execCommand(
        binaryPaths.ffprobePath,
        ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", path],
        { timeout: 30_000 },
      );
      return parseProbeOutput(stdout);
    },
  };
}

export function parseProbeOutput(json: string): ProbedMedia {
  const parsed = JSON.parse(json) as {
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      duration?: string;
      avg_frame_rate?: string;
    }>;
    format?: { duration?: string };
  };
  const video = parsed.streams?.find((stream) => stream.codec_type === "video");
  if (!video || !video.width || !video.height) {
    throw new VideoFfmpegError("probe", "ffprobe found no video stream", json);
  }
  const rawFps = video.r_frame_rate ?? video.avg_frame_rate ?? "0/1";
  const [numerator, denominator] = rawFps.split("/").map((part) => Number(part));
  const fps = denominator > 0 ? numerator / denominator : 0;
  const durationSeconds = Number(parsed.format?.duration ?? video.duration ?? "0");
  const hasAudio = (parsed.streams ?? []).some((stream) => stream.codec_type === "audio");
  return {
    width: video.width,
    height: video.height,
    fps,
    durationMs: Math.round(durationSeconds * 1000),
    hasAudio,
  };
}

export function buildEncodeArgs(options: { fps: number; outPath: string }): string[] {
  return [
    "-y",
    "-f",
    "image2pipe",
    "-vcodec",
    "png",
    "-framerate",
    String(options.fps),
    "-i",
    "-",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    options.outPath,
  ];
}

export function buildConcatArgs(outPath: string, listPath: string): string[] {
  return ["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", outPath];
}

/**
 * Encodes PNG frames fed through stdin. When ffmpeg exits early, the frame writer's next `write`
 * throws with ffmpeg's stderr so the render loop stops instead of filling a broken pipe.
 */
export async function encodePngStreamToMp4(
  options: EncodePngStreamOptions,
  dependencies: EncodePngStreamDependencies,
): Promise<void> {
  const spawnProcess = dependencies.spawnProcess ?? defaultSpawnProcess;
  const terminateProcess = dependencies.terminateProcess ?? defaultTerminateProcess;
  await mkdir(dirname(resolve(options.outPath)), { recursive: true });

  const child = spawnProcess(dependencies.ffmpegPath, buildEncodeArgs(options), {
    stdio: ["pipe", "ignore", "pipe"],
  });
  options.onSpawn?.(child);
  const stderr = collectStderr(child);
  const exit = trackExit(child);
  let didTimeOut = false;
  const stop = monitorProcess({
    exit,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: options.signal,
    child,
    terminateProcess,
    onTimeout: () => {
      didTimeOut = true;
    },
  });

  try {
    if (options.signal?.aborted) {
      throw abortError();
    }
    await options.writeFrames((frame) => {
      if (exit.hasExited()) {
        throw new VideoFfmpegError(
          "encode",
          `ffmpeg closed before all frames were written: ${stderr()}`,
          stderr(),
        );
      }
      child.stdin?.write(frame);
    });
    child.stdin?.end();
  } catch (error) {
    stop();
    if (!exit.hasExited()) {
      await terminateProcess(child, { gracefulTimeoutMs: 1_000 });
    }
    throw error instanceof VideoFfmpegError
      ? error
      : new VideoFfmpegError("encode", `${(error as Error).message}: ${stderr()}`, stderr());
  }

  const result = await exit.promise;
  stop();
  if (result.timedOut || didTimeOut) {
    throw new VideoFfmpegError("encode", `ffmpeg encode timed out: ${stderr()}`, stderr());
  }
  if (options.signal?.aborted) {
    throw abortError();
  }
  if (result.code !== 0) {
    throw new VideoFfmpegError(
      "encode",
      `ffmpeg exited with code ${result.code ?? "null"}: ${stderr()}`,
      stderr(),
    );
  }
}

export function validateSceneContinuity(scenes: VideoAssembleScene[]): VideoAssembleScene[] {
  if (scenes.length === 0) {
    throw new VideoFfmpegError("assemble", "at least one scene is required", "");
  }
  const ordered = [...scenes].sort((left, right) => left.startMs - right.startMs);
  let expectedStart = 0;
  for (const scene of ordered) {
    if (!Number.isFinite(scene.startMs) || !Number.isFinite(scene.endMs)) {
      throw new VideoFfmpegError("assemble", `scene ${scene.path} has a non-finite time range`, "");
    }
    if (scene.endMs <= scene.startMs) {
      throw new VideoFfmpegError(
        "assemble",
        `scene ${scene.path} ends at ${scene.endMs}ms but starts at ${scene.startMs}ms`,
        "",
      );
    }
    if (scene.startMs !== expectedStart) {
      const kind = scene.startMs < expectedStart ? "overlaps" : "leaves a gap before";
      throw new VideoFfmpegError(
        "assemble",
        `scene ${scene.path} starts at ${scene.startMs}ms and ${kind} the previous scene ending at ${expectedStart}ms`,
        "",
      );
    }
    expectedStart = scene.endMs;
  }
  return ordered;
}

export async function assembleScenesToMp4(
  options: AssembleScenesOptions,
): Promise<VideoAssembleResult> {
  const ordered = validateSceneContinuity(options.scenes);
  const probed = await Promise.all(ordered.map((scene) => options.probe.probeMedia(scene.path)));
  const usesFilterGraph = needsScaleOrConcat(probed, options);
  const concatListPath = `${resolve(options.outPath)}.concat.txt`;
  const args = usesFilterGraph
    ? buildFilterGraphArgs(options, ordered)
    : buildConcatArgs(options.outPath, await writeConcatList(concatListPath, ordered));
  const spawnProcess = options.spawnProcess ?? defaultSpawnProcess;
  const terminateProcess = options.terminateProcess ?? defaultTerminateProcess;

  await mkdir(dirname(resolve(options.outPath)), { recursive: true });
  const child = spawnProcess(options.binaryPaths.ffmpegPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderr = collectStderr(child);
  const exit = trackExit(child);
  let didTimeOut = false;
  const stop = monitorProcess({
    exit,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal: options.signal,
    child,
    terminateProcess,
    onTimeout: () => {
      didTimeOut = true;
    },
  });
  const result = await exit.promise;
  stop();
  if (result.timedOut || didTimeOut) {
    throw new VideoFfmpegError("assemble", `ffmpeg assemble timed out: ${stderr()}`, stderr());
  }
  if (options.signal?.aborted) {
    throw abortError();
  }
  if (result.code !== 0) {
    throw new VideoFfmpegError(
      "assemble",
      `ffmpeg exited with code ${result.code ?? "null"}: ${stderr()}`,
      stderr(),
    );
  }

  const durationMs = ordered[ordered.length - 1].endMs;
  const manifestPath = `${options.outPath}.manifest.json`;
  await writeFile(
    manifestPath,
    JSON.stringify(
      {
        outPath: resolve(options.outPath),
        width: options.width,
        height: options.height,
        fps: options.fps,
        durationMs,
        scenes: ordered,
        audio: options.audio ?? [],
        ...(options.subtitlesPath ? { subtitlesPath: resolve(options.subtitlesPath) } : {}),
      },
      null,
      2,
    ),
  );
  return { outPath: resolve(options.outPath), manifestPath, durationMs };
}

function needsScaleOrConcat(probed: ProbedMedia[], options: VideoAssembleOptions): boolean {
  const mismatched = probed.some(
    (media) =>
      media.width !== options.width ||
      media.height !== options.height ||
      Math.abs(media.fps - options.fps) > 0.01,
  );
  return mismatched || Boolean(options.audio?.length) || Boolean(options.subtitlesPath);
}

async function writeConcatList(listPath: string, scenes: VideoAssembleScene[]): Promise<string> {
  const lines = scenes.map((scene) => `file '${escapeConcatPath(scene.path)}'`);
  await mkdir(dirname(listPath), { recursive: true });
  await writeFile(listPath, `${lines.join("\n")}\n`);
  return listPath;
}

function buildFilterGraphArgs(
  options: VideoAssembleOptions,
  scenes: VideoAssembleScene[],
): string[] {
  const filters: string[] = [];
  const inputs: string[] = [];
  for (const [index, scene] of scenes.entries()) {
    inputs.push("-i", scene.path);
    filters.push(
      `[${index}:v]scale=${options.width}:${options.height}:force_original_aspect_ratio=decrease,` +
        `pad=${options.width}:${options.height}:(ow-iw)/2:(oh-ih)/2,fps=${options.fps},setsar=1[v${index}]`,
    );
  }

  const audioInputs: Array<{ inputIndex: number; track: VideoAssembleAudioTrack }> = [];
  for (const track of options.audio ?? []) {
    inputs.push("-i", track.path);
    audioInputs.push({ inputIndex: scenes.length + audioInputs.length, track });
  }
  const subtitleInputIndex = options.subtitlesPath ? scenes.length + audioInputs.length : null;
  if (options.subtitlesPath) {
    inputs.push("-i", options.subtitlesPath);
  }

  const concatInputs = scenes.map((_scene, index) => `[v${index}]`).join("");
  filters.push(`${concatInputs}concat=n=${scenes.length}:v=1:a=0[vout]`);

  let audioLabel: string | null = null;
  if (audioInputs.length > 0) {
    const mixInputs = audioInputs.map(({ inputIndex, track }, index) => {
      const delayMs = Math.max(0, track.startMs ?? 0);
      const volume = track.volume ?? 1;
      filters.push(`[${inputIndex}:a]adelay=${delayMs}|${delayMs},volume=${volume}[a${index}]`);
      return `[a${index}]`;
    });
    filters.push(`${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=longest[aout]`);
    audioLabel = "[aout]";
  }

  const mapArgs = ["-map", "[vout]"];
  if (audioLabel) {
    mapArgs.push("-map", audioLabel);
  }
  const subtitleArgs =
    subtitleInputIndex === null ? [] : ["-map", `${subtitleInputIndex}:s:0`, "-c:s", "mov_text"];

  return [
    "-y",
    ...inputs,
    "-filter_complex",
    filters.join(";"),
    ...mapArgs,
    ...subtitleArgs,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(options.fps),
    "-movflags",
    "+faststart",
    options.outPath,
  ];
}

interface ExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

interface TrackedExit {
  promise: Promise<ExitResult>;
  hasExited(): boolean;
  settle(result: ExitResult): void;
}

function trackExit(child: SpawnedVideoProcess): TrackedExit {
  let settled = false;
  let resolveExit: (value: ExitResult) => void = () => undefined;
  const promise = new Promise<ExitResult>((resolvePromise) => {
    resolveExit = resolvePromise;
  });
  const settle = (value: ExitResult) => {
    if (settled) {
      return;
    }
    settled = true;
    resolveExit(value);
  };
  child.once("close", (code, signal) => settle({ code, signal, timedOut: false }));
  child.once("error", () => settle({ code: null, signal: null, timedOut: false }));
  return {
    promise,
    hasExited: () => settled,
    settle,
  };
}

function monitorProcess(params: {
  exit: TrackedExit;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  child: SpawnedVideoProcess;
  terminateProcess: TerminateVideoProcess;
  onTimeout: () => void;
}): () => void {
  let stopped = false;
  const terminate = (timedOut: boolean) => {
    if (timedOut) {
      params.onTimeout();
    }
    params.exit.settle({ code: null, signal: "SIGKILL", timedOut });
    void params.terminateProcess(params.child, { gracefulTimeoutMs: 1_000 });
  };
  const timer = setTimeout(() => terminate(true), params.timeoutMs);
  const onAbort = () => terminate(false);
  params.signal?.addEventListener("abort", onAbort, { once: true });
  if (params.signal?.aborted) {
    onAbort();
  }
  return () => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onAbort);
  };
}

function collectStderr(child: SpawnedVideoProcess): () => string {
  let buffer = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    buffer = (buffer + chunk.toString("utf8")).slice(-STDERR_LIMIT);
  });
  return () => buffer;
}

function defaultTerminateProcess(
  child: VideoProcessHandle,
  options: { gracefulTimeoutMs: number },
): Promise<unknown> {
  return terminateWithTreeKill(child, options);
}

function abortError(): Error {
  const error = new Error("ffmpeg operation aborted");
  error.name = "AbortError";
  return error;
}

function defaultSpawnProcess(
  command: string,
  args: string[],
  options: { stdio: [StdioMode, StdioMode, StdioMode] },
): SpawnedVideoProcess {
  return spawn(command, args, { stdio: options.stdio });
}

function escapeConcatPath(path: string): string {
  return resolve(path).replace(/'/g, "'\\''");
}
