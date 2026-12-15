/**
 * Public surface of the video tools module. The rest of the daemon imports from here so the
 * internal files stay free to move.
 */
export {
  registerVideoTools,
  VideoAssembleInputSchema,
  VideoCheckSceneInputSchema,
  VideoExtractKeyframesInputSchema,
  VideoRenderSceneInputSchema,
  VideoWorkspacePathError,
  resolveCallerPath,
} from "./tools.js";
export {
  createVideoRenderPool,
  VideoSceneLoadError,
  VideoRenderTimeoutError,
} from "./render-pool.js";
export { VideoBinaryMissingError, resolveVideoBinaries } from "./binaries.js";
export { VideoFfmpegError } from "./ffmpeg.js";
export type {
  VideoAssembleAudioTrack,
  VideoAssembleResult,
  VideoAssembleScene,
  VideoBinaryPaths,
  VideoBinaryResolution,
  VideoCallerAgentContext,
  VideoDiagnostics,
  VideoExtractResult,
  VideoInspectSceneOptions,
  VideoKeyframe,
  VideoRenderPool,
  VideoRenderResult,
  VideoRenderSceneOptions,
  VideoStaticCheckResult,
  VideoStaticIssue,
  VideoToolName,
  RegisterVideoToolsOptions,
} from "./types.js";
export type { CreateVideoRenderPoolOptions, VideoChromiumLauncher } from "./render-pool.js";
export type { StaticCheckOptions } from "./static-checker.js";
export type { VideoToolRegistrationDependencies } from "./tools.js";
