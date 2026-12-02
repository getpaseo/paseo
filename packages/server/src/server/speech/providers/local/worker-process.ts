import pino from "pino";

import type { StreamingTranscriptionSession } from "../../speech-provider.js";
import type { TurnDetectionSession } from "../../turn-detection-provider.js";
import { getLocalSpeechModelDir, type LocalSttModelId, type LocalTtsModelId } from "./models.js";
import { getLocalSttEngine, getLocalTtsEngine } from "./sherpa/model-catalog.js";
import { createSttModelCache } from "./stt-model-cache.js";
import { SherpaOfflineRecognizerEngine } from "./sherpa/sherpa-offline-recognizer.js";
import { SherpaOnnxParakeetSTT } from "./sherpa/sherpa-parakeet-stt.js";
import { SherpaParakeetRealtimeTranscriptionSession } from "./sherpa/sherpa-parakeet-realtime-session.js";
import { SherpaOnnxTTS } from "./sherpa/sherpa-tts.js";
import {
  ensureSileroVadModel,
  SherpaSileroTurnDetectionProvider,
} from "./sherpa/silero-vad-provider.js";
import type {
  LocalSpeechWorkerConfig,
  LocalSpeechWorkerRequest,
  LocalSpeechWorkerToParentMessage,
} from "./worker-protocol.js";
import { bufferToWorkerBytes, workerBytesToBuffer } from "./worker-bytes.js";

process.title = "Paseo Voice";

type LocalSttEngine = SherpaOfflineRecognizerEngine;

const logger = pino({
  level: process.env.PASEO_LOG_LEVEL ?? "info",
}).child({ module: "speech", component: "local-worker" });

const ttsProviders = new Map<string, SherpaOnnxTTS>();
const sessions = new Map<string, StreamingTranscriptionSession | TurnDetectionSession>();
const unsubscribeBySessionId = new Map<string, Array<() => void>>();
let ipcClosing = false;

function sendToParent(message: LocalSpeechWorkerToParentMessage): void {
  if (ipcClosing || !process.connected || !process.send) {
    return;
  }
  try {
    process.send(message, (error) => {
      if (error) {
        ipcClosing = true;
      }
    });
  } catch {
    ipcClosing = true;
  }
}

function sttModelId(
  config: LocalSpeechWorkerConfig,
  model: "voice" | "dictation",
): LocalSttModelId {
  return (model === "voice" ? config.voiceSttModel : config.dictationSttModel) as LocalSttModelId;
}

function ttsModelId(config: LocalSpeechWorkerConfig): LocalTtsModelId {
  return config.voiceTtsModel as LocalTtsModelId;
}

function ttsKey(config: LocalSpeechWorkerConfig): string {
  return [
    config.modelsDir,
    config.voiceTtsModel,
    config.voiceTtsSpeakerId ?? 0,
    config.voiceTtsSpeed ?? 1,
  ].join(":");
}

interface LoadedSttModel {
  engine: LocalSttEngine;
  provider: SherpaOnnxParakeetSTT;
}

const sttModels = createSttModelCache<LoadedSttModel>({
  load: ({ modelsDir, modelId, language }) => {
    const engine = new SherpaOfflineRecognizerEngine(
      {
        modelDir: getLocalSpeechModelDir(modelsDir, modelId),
        engine: getLocalSttEngine(modelId),
        language,
        numThreads: 2,
        debug: 0,
      },
      logger,
    );
    return { engine, provider: new SherpaOnnxParakeetSTT({ engine }, logger) };
  },
});

// Each owner keeps the model it last used, so voice and dictation can run different languages on
// one model without reloading it. Batch transcription has no language and must not evict either.
function getSttModel(params: {
  owner: "voice" | "dictation" | "batch-transcription";
  config: LocalSpeechWorkerConfig;
  model: "voice" | "dictation";
  language?: string;
}): LoadedSttModel {
  const { owner, config, model, language } = params;
  return sttModels.get({
    owner,
    modelsDir: config.modelsDir,
    modelId: sttModelId(config, model),
    language,
  });
}

function getTtsProvider(config: LocalSpeechWorkerConfig): SherpaOnnxTTS {
  const key = ttsKey(config);
  const existing = ttsProviders.get(key);
  if (existing) {
    return existing;
  }
  const modelDir = getLocalSpeechModelDir(config.modelsDir, ttsModelId(config));
  const created = new SherpaOnnxTTS(
    {
      modelId: ttsModelId(config),
      modelDir,
      engine: getLocalTtsEngine(ttsModelId(config)),
      speakerId: config.voiceTtsSpeakerId,
      speed: config.voiceTtsSpeed,
    },
    logger,
  );
  ttsProviders.set(key, created);
  return created;
}

function cleanupSession(sessionId: string): void {
  const unsubscribe = unsubscribeBySessionId.get(sessionId);
  if (unsubscribe) {
    for (const fn of unsubscribe) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }
  unsubscribeBySessionId.delete(sessionId);
  const session = sessions.get(sessionId);
  sessions.delete(sessionId);
  try {
    session?.close();
  } catch {
    // ignore
  }
}

function trackTranscriptionSession(
  sessionId: string,
  session: StreamingTranscriptionSession,
): void {
  session.on("committed", (payload) => {
    sendToParent({ type: "session.committed", sessionId, payload });
  });
  session.on("transcript", (payload) => {
    sendToParent({ type: "session.transcript", sessionId, payload });
  });
  session.on("error", (err) => {
    sendToParent({
      type: "session.error",
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
  unsubscribeBySessionId.set(sessionId, []);
}

function trackTurnDetectionSession(sessionId: string, session: TurnDetectionSession): void {
  session.on("speech_started", () => {
    sendToParent({ type: "session.speech_started", sessionId });
  });
  session.on("speech_stopped", () => {
    sendToParent({ type: "session.speech_stopped", sessionId });
  });
  session.on("error", (err) => {
    sendToParent({
      type: "session.error",
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
  unsubscribeBySessionId.set(sessionId, []);
}

async function createSession(
  message: Extract<LocalSpeechWorkerRequest, { type: "session.create" }>,
) {
  cleanupSession(message.sessionId);
  if (message.kind === "vad") {
    let vadModelPath: string | undefined;
    try {
      vadModelPath = await ensureSileroVadModel(message.config.modelsDir, logger);
    } catch (err) {
      logger.warn({ err }, "Failed to provision Silero VAD model, falling back to bundled");
    }
    const provider = new SherpaSileroTurnDetectionProvider({ modelPath: vadModelPath }, logger);
    const session = provider.createSession({ logger });
    trackTurnDetectionSession(message.sessionId, session);
    await session.connect();
    sessions.set(message.sessionId, session);
    return { requiredSampleRate: session.requiredSampleRate };
  }

  const model = message.kind === "voiceStt" ? "voice" : "dictation";
  const { engine, provider } = getSttModel({
    owner: model,
    config: message.config,
    model,
    language: message.language,
  });
  const session =
    message.kind === "voiceStt"
      ? provider.createSession({ logger })
      : new SherpaParakeetRealtimeTranscriptionSession({ engine });
  trackTranscriptionSession(message.sessionId, session);
  await session.connect();
  sessions.set(message.sessionId, session);
  return { requiredSampleRate: session.requiredSampleRate };
}

function sendOk(requestId: string, result?: unknown): void {
  sendToParent({ type: "response", requestId, ok: true, result });
}

type LocalSpeechWorkerSessionRequest = Extract<
  LocalSpeechWorkerRequest,
  {
    type:
      | "session.append"
      | "session.commit"
      | "session.clear"
      | "session.flush"
      | "session.reset"
      | "session.close";
  }
>;

function handleSessionRequest(message: LocalSpeechWorkerSessionRequest): void {
  if (message.type === "session.close") {
    cleanupSession(message.sessionId);
    sendOk(message.requestId);
    return;
  }

  const session = sessions.get(message.sessionId);
  switch (message.type) {
    case "session.append":
      session?.appendPcm16(workerBytesToBuffer(message.audio));
      break;
    case "session.commit":
      if (session && "commit" in session) {
        session.commit();
      }
      break;
    case "session.clear":
      if (session && "clear" in session) {
        session.clear();
      }
      break;
    case "session.flush":
      if (session && "flush" in session) {
        session.flush();
      }
      break;
    case "session.reset":
      if (session && "reset" in session) {
        session.reset();
      }
      break;
  }
  sendOk(message.requestId);
}

async function handleRequest(message: LocalSpeechWorkerRequest): Promise<void> {
  if (message.type === "tts.synthesize") {
    const result = await getTtsProvider(message.config).synthesizeSpeech(message.text);
    const chunks: Buffer[] = [];
    for await (const chunk of result.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    sendOk(message.requestId, {
      audio: bufferToWorkerBytes(Buffer.concat(chunks)),
      format: result.format,
    });
    return;
  }

  if (message.type === "stt.transcribe") {
    const result = await getSttModel({
      owner: "batch-transcription",
      config: message.config,
      model: message.model,
    }).provider.transcribeAudio(workerBytesToBuffer(message.audio), message.format);
    sendOk(message.requestId, result);
    return;
  }

  if (message.type === "session.create") {
    const result = await createSession(message);
    sendOk(message.requestId, result);
    return;
  }

  handleSessionRequest(message);
}

process.on("message", (message: LocalSpeechWorkerRequest) => {
  void handleRequest(message).catch((error: unknown) => {
    sendToParent({
      type: "response",
      requestId: message.requestId,
      ok: false,
      error: error instanceof Error ? error.message : "Local speech worker request failed",
    });
  });
});

process.once("disconnect", () => {
  ipcClosing = true;
  for (const sessionId of Array.from(sessions.keys())) {
    cleanupSession(sessionId);
  }
  for (const tts of ttsProviders.values()) {
    try {
      tts.free();
    } catch {
      // ignore
    }
  }
  for (const { engine } of sttModels.models()) {
    engine.free();
  }
});
