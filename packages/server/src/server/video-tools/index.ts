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
  VideoTtsBreezeblueInputSchema,
  VideoTtsListVoicesInputSchema,
  VideoWorkspacePathError,
  resolveCallerPath,
} from "./tools.js";
export {
  createVideoRenderPool,
  VideoSceneLoadError,
  VideoRenderTimeoutError,
} from "./render-pool.js";
export { VideoBinaryMissingError, resolveVideoBinaries } from "./binaries.js";
export {
  BREEZEBLUE_CHUNK_CHAR_LIMIT,
  BreezeblueError,
  BreezeblueMissingApiKeyError,
  breezeblueClientFromConfig,
  buildTalkcraftTiming,
  buildTalkcraftTimestamps,
  listBreezeblueModels,
  listBreezeblueVoices,
  splitBreezeblueText,
  synthesizeBreezeblueSpeech,
} from "./breezeblue.js";
export type {
  BreezeblueClient,
  BreezeblueFfmpegDependencies,
  BreezeblueListVoicesOptions,
  BreezeblueModel,
  BreezeblueOutputFormat,
  BreezeblueSynthesisRequest,
  BreezeblueSynthesisResult,
  BreezeblueTalkcraftTimestamps,
  BreezeblueTalkcraftTiming,
  BreezeblueVoice,
  BreezeblueVoiceList,
  BreezeblueVoiceSettings,
  BreezeblueWordTimestamp,
} from "./breezeblue.js";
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
