import { mkdir } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { PaseoToolInputError, type PaseoToolResult } from "../agent/tools/types.js";
import { resolveVideoBinaries } from "./binaries.js";
import { assembleScenesToMp4, createFfmpegProbe, encodePngStreamToMp4 } from "./ffmpeg.js";
import { checkVideoSceneStatic, isPathInside, PASEO_DURATION_META } from "./static-checker.js";
import type {
  RegisterVideoToolsOptions,
  VideoBinaryResolution,
  VideoCallerAgentContext,
  VideoExtractResult,
  VideoRenderPool,
  VideoDiagnostics,
  VideoStaticCheckResult,
  VideoStaticIssue,
} from "./types.js";

const DEFAULT_WIDTH = 1080;
const DEFAULT_HEIGHT = 1920;
const DEFAULT_FPS = 30;
const DEFAULT_KEYFRAMES = 3;
const DEFAULT_INLINE_IMAGES_LIMIT = 4;
const MAX_INLINE_IMAGES_LIMIT = 8;
const MAX_KEYFRAMES = 24;
const DEFAULT_SCENE_DURATION_MS = 3_000;

const DimensionSchema = z.number().int().min(16).max(7680);
const FpsSchema = z.number().int().min(1).max(120);
const NonEmptyPathSchema = z.string().trim().min(1);

export const VideoCheckSceneInputSchema = z.object({
  htmlPath: NonEmptyPathSchema.describe("Scene entry HTML, relative to the workspace or absolute."),
  expectedDurationMs: z.number().int().positive().optional(),
});

export const VideoExtractKeyframesInputSchema = z.object({
  htmlPath: NonEmptyPathSchema,
  timestampsMs: z
    .array(z.number().min(0))
    .min(1)
    .max(MAX_KEYFRAMES)
    .optional()
    .describe(
      "Capture times in milliseconds. Defaults to three frames spread across the duration.",
    ),
  outDir: NonEmptyPathSchema.optional().describe("Defaults to <workspace>/previews/<scene name>/."),
  width: DimensionSchema.default(DEFAULT_WIDTH),
  height: DimensionSchema.default(DEFAULT_HEIGHT),
  inlineImagesLimit: z
    .number()
    .int()
    .min(0)
    .max(MAX_INLINE_IMAGES_LIMIT)
    .default(DEFAULT_INLINE_IMAGES_LIMIT),
});

export const VideoRenderSceneInputSchema = z.object({
  htmlPath: NonEmptyPathSchema,
  outPath: NonEmptyPathSchema.describe("Destination .mp4, relative to the workspace."),
  width: DimensionSchema.default(DEFAULT_WIDTH),
  height: DimensionSchema.default(DEFAULT_HEIGHT),
  fps: FpsSchema.default(DEFAULT_FPS),
  durationMs: z.number().int().positive().optional(),
});

export const VideoAssembleSceneInputSchema = z.object({
  path: NonEmptyPathSchema,
  startMs: z.number().int().min(0),
  endMs: z.number().int().positive(),
});

export const VideoAssembleInputSchema = z.object({
  scenes: z.array(VideoAssembleSceneInputSchema).min(1).max(64),
  outPath: NonEmptyPathSchema,
  width: DimensionSchema.default(DEFAULT_WIDTH),
  height: DimensionSchema.default(DEFAULT_HEIGHT),
  fps: FpsSchema.default(DEFAULT_FPS),
  audio: z
    .array(
      z.object({
        path: NonEmptyPathSchema,
        startMs: z.number().int().min(0).default(0),
        volume: z.number().min(0).max(4).default(1),
      }),
    )
    .max(8)
    .optional(),
  subtitlesPath: NonEmptyPathSchema.optional(),
});

export type VideoCheckSceneInput = z.infer<typeof VideoCheckSceneInputSchema>;
export type VideoExtractKeyframesInput = z.infer<typeof VideoExtractKeyframesInputSchema>;
export type VideoRenderSceneInput = z.infer<typeof VideoRenderSceneInputSchema>;
export type VideoAssembleInput = z.infer<typeof VideoAssembleInputSchema>;

export class VideoWorkspacePathError extends Error {
  constructor(
    readonly requestedPath: string,
    callerCwd: string,
  ) {
    super(
      `${requestedPath} is outside the caller workspace ${callerCwd}. Video tools only read and write inside the agent's workspace.`,
    );
    this.name = "VideoWorkspacePathError";
  }
}

export interface VideoToolRegistrationDependencies {
  /** Overrides binary discovery, for tests and hosts that ship their own Chromium and FFmpeg. */
  resolveBinaries?: () => Promise<VideoBinaryResolution>;
  encodePngStream?: typeof encodePngStreamToMp4;
}

export function registerVideoTools(
  options: RegisterVideoToolsOptions,
  dependencies: VideoToolRegistrationDependencies = {},
): void {
  const { registerTool } = options;
  const encodePngStream = dependencies.encodePngStream ?? encodePngStreamToMp4;
  const binaries = memoizeBinaries(dependencies.resolveBinaries ?? resolveVideoBinaries);
  const { renderPool } = options;

  registerTool(
    "video_check_scene",
    {
      title: "Check video scene",
      description:
        "Statically check an HTML scene before rendering: verifies the HTML and every linked local asset exists inside the workspace, flags network references and nondeterminism, and compares the declared duration.",
      inputSchema: VideoCheckSceneInputSchema.shape,
    },
    async (input, context) => {
      const parsed = VideoCheckSceneInputSchema.parse(input);
      const caller = requireCallerAgent(options);
      const htmlPath = await resolveCallerPath(parsed.htmlPath, caller);
      const result = await checkVideoSceneStatic({
        htmlPath,
        callerCwd: caller.cwd,
        ...(parsed.expectedDurationMs !== undefined
          ? { expectedDurationMs: parsed.expectedDurationMs }
          : {}),
      });
      throwIfAborted(context.signal);
      return {
        content: [{ type: "text", text: formatSummary(result) }],
        structuredContent: result,
        ...(result.ok ? {} : { isError: true }),
      };
    },
  );

  registerTool(
    "video_extract_keyframes",
    {
      title: "Extract scene keyframes",
      description:
        "Render an HTML scene at specific timestamps in headless Chromium and save PNG keyframes into the workspace. Up to 4 keyframes are also returned as images so you can inspect them directly.",
      inputSchema: VideoExtractKeyframesInputSchema.shape,
    },
    async (input, context) => {
      const parsed = VideoExtractKeyframesInputSchema.parse(input);
      const caller = requireCallerAgent(options);
      const htmlPath = await resolveCallerPath(parsed.htmlPath, caller);
      const outDir = await resolveCallerPath(
        parsed.outDir ?? join("previews", sceneDirectoryName(htmlPath)),
        caller,
      );
      const staticCheck = await checkVideoSceneStatic({ htmlPath, callerCwd: caller.cwd });
      throwIfAborted(context.signal);
      if (!staticCheck.ok) {
        return failureResult(formatSummary(staticCheck));
      }
      const timestampsMs = parsed.timestampsMs ?? defaultTimestamps(staticCheck.durationMs);
      const result = await renderPool.inspectScene({
        htmlPath,
        callerCwd: caller.cwd,
        width: parsed.width,
        height: parsed.height,
        timestampsMs,
        outDir,
        ...(context.signal ? { signal: context.signal } : {}),
      });
      return keyframeResult({ result, outDir, inlineImagesLimit: parsed.inlineImagesLimit });
    },
  );

  registerTool(
    "video_render_scene",
    {
      title: "Render scene to MP4",
      description: `Render an HTML scene frame by frame with a deterministic virtual clock, encode it with FFmpeg, and write an MP4 into the workspace. Declare the scene length with <meta name="${PASEO_DURATION_META}" content="<ms>"> or pass durationMs.`,
      inputSchema: VideoRenderSceneInputSchema.shape,
    },
    async (input, context) => {
      const parsed = VideoRenderSceneInputSchema.parse(input);
      const caller = requireCallerAgent(options);
      const htmlPath = await resolveCallerPath(parsed.htmlPath, caller);
      const outPath = await resolveMp4Path(parsed.outPath, caller);
      const staticCheck = await checkVideoSceneStatic({
        htmlPath,
        callerCwd: caller.cwd,
        ...(parsed.durationMs !== undefined ? { expectedDurationMs: parsed.durationMs } : {}),
      });
      if (!staticCheck.ok) {
        return failureResult(formatSummary(staticCheck));
      }
      const durationMs = parsed.durationMs ?? staticCheck.durationMs;
      if (durationMs === null) {
        return failureResult(
          `The scene does not declare <meta name="${PASEO_DURATION_META}" content="<ms>">; pass durationMs explicitly.`,
        );
      }
      const paths = await binaries();
      throwIfAborted(context.signal);
      const frameCount = Math.ceil((durationMs / 1000) * parsed.fps);
      await mkdir(dirname(outPath), { recursive: true });
      const rendered = await renderSceneToFile({
        renderPool,
        encodePngStream,
        ffmpegPath: paths.ffmpegPath,
        htmlPath,
        callerCwd: caller.cwd,
        outPath,
        width: parsed.width,
        height: parsed.height,
        fps: parsed.fps,
        frameCount,
        signal: context.signal,
        notifyProgress: context.notifyProgress,
      });
      const lines = [
        `Rendered ${frameCount} frame${frameCount === 1 ? "" : "s"} at ${parsed.fps}fps to ${outPath} (${durationMs}ms).`,
        ...formatDiagnostics(rendered.diagnostics),
        ...staticCheck.warnings.map((issue) => `Warning [${issue.code}]: ${issue.message}`),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          outPath,
          durationMs,
          frameCount,
          fps: parsed.fps,
          width: parsed.width,
          height: parsed.height,
          diagnostics: rendered.diagnostics,
          warnings: staticCheck.warnings,
        },
      };
    },
  );

  registerTool(
    "video_assemble",
    {
      title: "Assemble scenes into MP4",
      description:
        "Concatenate rendered scene MP4s on a continuous timeline, optionally mixing audio tracks and burning in subtitles, and write the final MP4 plus a manifest JSON.",
      inputSchema: VideoAssembleInputSchema.shape,
    },
    async (input, context) => {
      const parsed = VideoAssembleInputSchema.parse(input);
      const caller = requireCallerAgent(options);
      const outPath = await resolveMp4Path(parsed.outPath, caller);
      const scenes = await Promise.all(
        parsed.scenes.map(async (scene) => ({
          path: await resolveCallerPath(scene.path, caller),
          startMs: scene.startMs,
          endMs: scene.endMs,
        })),
      );
      const audio = parsed.audio
        ? await Promise.all(
            parsed.audio.map(async (track) => ({
              ...track,
              path: await resolveCallerPath(track.path, caller),
            })),
          )
        : undefined;
      const subtitlesPath =
        parsed.subtitlesPath === undefined
          ? undefined
          : await resolveCallerPath(parsed.subtitlesPath, caller);
      const paths = await binaries();
      throwIfAborted(context.signal);
      const result = await assembleScenesToMp4({
        scenes,
        outPath,
        ...(audio ? { audio } : {}),
        ...(subtitlesPath ? { subtitlesPath } : {}),
        width: parsed.width,
        height: parsed.height,
        fps: parsed.fps,
        binaryPaths: paths,
        probe: createFfmpegProbe(paths),
        ...(context.signal ? { signal: context.signal } : {}),
      });
      return {
        content: [
          {
            type: "text",
            text: `Assembled ${scenes.length} scene${scenes.length === 1 ? "" : "s"} into ${result.outPath} (${result.durationMs}ms). Manifest: ${result.manifestPath}`,
          },
        ],
        structuredContent: result,
      };
    },
  );
}

interface RenderSceneToFileOptions {
  renderPool: VideoRenderPool;
  encodePngStream: typeof encodePngStreamToMp4;
  ffmpegPath: string;
  htmlPath: string;
  callerCwd: string;
  outPath: string;
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  signal: AbortSignal | undefined;
  notifyProgress: (() => void) | undefined;
}

async function renderSceneToFile(options: RenderSceneToFileOptions): Promise<{
  diagnostics: VideoDiagnostics;
}> {
  let diagnostics: VideoDiagnostics | null = null;
  let renderedFrameCount = 0;
  await options.encodePngStream(
    {
      outPath: options.outPath,
      fps: options.fps,
      ...(options.signal ? { signal: options.signal } : {}),
      writeFrames: async (writeFrame) => {
        const result = await options.renderPool.renderSceneFrames({
          htmlPath: options.htmlPath,
          callerCwd: options.callerCwd,
          width: options.width,
          height: options.height,
          fps: options.fps,
          frameCount: options.frameCount,
          onFrame: (frameIndex, pngBuffer) => {
            writeFrame(pngBuffer);
            renderedFrameCount = frameIndex + 1;
            if (frameIndex > 0 && frameIndex % 30 === 0) {
              options.notifyProgress?.();
            }
          },
          ...(options.signal ? { signal: options.signal } : {}),
        });
        diagnostics = result.diagnostics;
      },
    },
    { ffmpegPath: options.ffmpegPath },
  );
  if (renderedFrameCount !== options.frameCount) {
    throw new Error(
      `Scene produced ${renderedFrameCount} frames but ${options.frameCount} were expected`,
    );
  }
  if (!diagnostics) {
    throw new Error("Scene render finished without reporting diagnostics");
  }
  return { diagnostics };
}

function memoizeBinaries(
  resolveBinaries: () => Promise<VideoBinaryResolution>,
): () => Promise<VideoBinaryResolution> {
  let cached: Promise<VideoBinaryResolution> | null = null;
  return () => {
    cached ??= resolveBinaries().catch((error: unknown) => {
      cached = null;
      throw error;
    });
    return cached;
  };
}

function requireCallerAgent(options: RegisterVideoToolsOptions): VideoCallerAgentContext {
  const caller = options.resolveCallerAgent();
  if (!caller) {
    throw new PaseoToolInputError(
      "Video tools need a caller agent. Start the agent from a Paseo workspace before using video tools.",
    );
  }
  return caller;
}

export async function resolveCallerPath(
  requestedPath: string,
  caller: VideoCallerAgentContext,
): Promise<string> {
  const workspaceRoot = resolve(caller.cwd);
  const absolute = isAbsolute(requestedPath)
    ? resolve(requestedPath)
    : resolve(workspaceRoot, requestedPath);
  if (!(await isPathInside(workspaceRoot, absolute))) {
    throw new VideoWorkspacePathError(absolute, workspaceRoot);
  }
  return absolute;
}

async function resolveMp4Path(
  requestedPath: string,
  caller: VideoCallerAgentContext,
): Promise<string> {
  const outPath = await resolveCallerPath(requestedPath, caller);
  if (extname(outPath).toLowerCase() !== ".mp4") {
    throw new PaseoToolInputError("outPath must end in .mp4");
  }
  return outPath;
}

function sceneDirectoryName(htmlPath: string): string {
  return basename(htmlPath, extname(htmlPath)) || "scene";
}

function defaultTimestamps(durationMs: number | null): number[] {
  const total = durationMs ?? DEFAULT_SCENE_DURATION_MS;
  if (total <= 0) {
    return [0];
  }
  const lastFrameOffset = Math.min(1000 / DEFAULT_FPS, total / 2);
  return Array.from({ length: DEFAULT_KEYFRAMES }, (_value, index) =>
    Math.round(((total - lastFrameOffset) * index) / (DEFAULT_KEYFRAMES - 1)),
  );
}

function keyframeResult(params: {
  result: VideoExtractResult;
  outDir: string;
  inlineImagesLimit: number;
}): PaseoToolResult {
  const { result, outDir, inlineImagesLimit } = params;
  const lines = [
    `Captured ${result.keyframes.length} keyframe${result.keyframes.length === 1 ? "" : "s"} into ${outDir}.`,
    ...result.keyframes.map(
      (keyframe) => `- ${keyframe.timestampMs}ms: ${keyframe.path ?? "(not written)"}`,
    ),
    ...formatDiagnostics(result.diagnostics),
    ...result.warnings.map((issue) => `Warning [${issue.code}]: ${issue.message}`),
  ];
  const images = result.keyframes.slice(0, inlineImagesLimit).map((keyframe) => ({
    type: "image",
    data: keyframe.pngBuffer.toString("base64"),
    mimeType: "image/png",
  }));
  return {
    content: [{ type: "text", text: lines.join("\n") }, ...images],
    structuredContent: {
      htmlPath: result.htmlPath,
      durationMs: result.durationMs,
      outDir,
      keyframes: result.keyframes.map((keyframe) => ({
        timestampMs: keyframe.timestampMs,
        path: keyframe.path,
      })),
      warnings: result.warnings,
      diagnostics: result.diagnostics,
    },
    ...(result.errors.length > 0 ? { isError: true } : {}),
  };
}

function formatSummary(result: VideoStaticCheckResult): string {
  const lines = [
    result.ok
      ? "Scene check passed."
      : `Scene check failed with ${result.errors.length} error${result.errors.length === 1 ? "" : "s"}.`,
  ];
  if (result.durationMs !== null) {
    lines.push(`Declared duration: ${result.durationMs}ms.`);
  }
  lines.push(
    ...result.errors.map((issue: VideoStaticIssue) => `Error [${issue.code}]: ${issue.message}`),
  );
  lines.push(
    ...result.warnings.map(
      (issue: VideoStaticIssue) => `Warning [${issue.code}]: ${issue.message}`,
    ),
  );
  return lines.join("\n");
}

function formatDiagnostics(diagnostics: VideoDiagnostics): string[] {
  return [
    ...diagnostics.pageErrors.map((message) => `Page error: ${message}`),
    ...diagnostics.failedRequests.map((message) => `Failed request: ${message}`),
    ...diagnostics.httpErrors.map((message) => `HTTP error: ${message}`),
    ...diagnostics.consoleMessages.map((message) => `Console: ${message}`),
  ];
}

function failureResult(text: string): {
  content: Array<{ type: string; text: string }>;
  isError: true;
} {
  return { content: [{ type: "text", text }], isError: true };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const error = new Error("Video tool call aborted");
    error.name = "AbortError";
    throw error;
  }
}
