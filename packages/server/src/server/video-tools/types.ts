import type { Logger } from "pino";
import type {
  PaseoToolConfig,
  PaseoToolExecutionContext,
  PaseoToolResult,
} from "../agent/tools/types.js";
import type { BreezeblueConfig } from "../persisted-config.js";

export type VideoToolName =
  | "video_check_scene"
  | "video_extract_keyframes"
  | "video_render_scene"
  | "video_assemble"
  | "video_tts_breezeblue"
  | "video_tts_list_voices";

export interface VideoBinaryPaths {
  ffmpegPath: string;
  ffprobePath: string;
}

export interface VideoCallerAgentContext {
  id: string;
  cwd: string;
  workspaceId?: string;
}

export interface VideoStaticIssue {
  code: string;
  message: string;
  path?: string;
}

export interface VideoStaticCheckResult {
  ok: boolean;
  htmlPath: string;
  durationMs: number | null;
  errors: VideoStaticIssue[];
  warnings: VideoStaticIssue[];
  assets: string[];
}

export interface VideoKeyframe {
  timestampMs: number;
  pngBuffer: Buffer;
  path?: string;
}

export interface VideoDiagnostics {
  consoleMessages: string[];
  pageErrors: string[];
  failedRequests: string[];
  httpErrors: string[];
}

export interface VideoInspectSceneOptions {
  htmlPath: string;
  callerCwd?: string;
  width: number;
  height: number;
  timestampsMs: number[];
  outDir?: string;
  signal?: AbortSignal;
}

export interface VideoExtractResult {
  htmlPath: string;
  durationMs: number | null;
  diagnostics: VideoDiagnostics;
  errors: VideoStaticIssue[];
  warnings: VideoStaticIssue[];
  keyframes: VideoKeyframe[];
}

export interface VideoRenderSceneOptions {
  htmlPath: string;
  callerCwd?: string;
  width: number;
  height: number;
  fps: number;
  frameCount: number;
  onFrame: (frameIndex: number, pngBuffer: Buffer) => Promise<void> | void;
  signal?: AbortSignal;
}

export interface VideoRenderResult {
  frameCount: number;
  fps: number;
  diagnostics: VideoDiagnostics;
}

export interface VideoAssembleAudioTrack {
  path: string;
  startMs?: number;
  volume?: number;
}

export interface VideoAssembleScene {
  path: string;
  startMs: number;
  endMs: number;
}

export interface VideoAssembleOptions {
  scenes: VideoAssembleScene[];
  outPath: string;
  audio?: VideoAssembleAudioTrack[];
  subtitlesPath?: string;
  width: number;
  height: number;
  fps: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  binaryPaths: VideoBinaryPaths;
}

export interface VideoAssembleResult {
  outPath: string;
  manifestPath: string;
  durationMs: number;
}

export interface VideoRenderPool {
  readonly maxConcurrentRenders: number;
  /** Runs a scene through the static checker, loads it in headless Chromium, and captures PNGs at the requested timestamps. */
  inspectScene(options: VideoInspectSceneOptions): Promise<VideoExtractResult>;
  /** Steps a scene through every frame and hands each PNG buffer to `onFrame`. */
  renderSceneFrames(options: VideoRenderSceneOptions): Promise<VideoRenderResult>;
  /** Releases the browser and waits for in-flight renders to settle. */
  dispose(): Promise<void>;
}

export interface VideoBinaryResolution extends VideoBinaryPaths {
  chromiumExecutablePath: string;
}

export interface RegisterVideoToolsOptions {
  registerTool: (
    name: VideoToolName,
    config: PaseoToolConfig,
    // Tool inputs arrive from providers as unknown JSON; the catalog-wide schema validates them before dispatch.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: (input: any, context: PaseoToolExecutionContext) => Promise<PaseoToolResult>,
  ) => void;
  renderPool: VideoRenderPool;
  resolveCallerAgent: () => VideoCallerAgentContext | null;
  /** Resolved Breezeblue credentials: saved config with the BREEZE_API_KEY override applied. */
  getBreezeblueConfig: () => BreezeblueConfig;
  logger: Logger;
}
