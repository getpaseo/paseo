import type pino from "pino";

import type { StreamingTranscriptionSession } from "../../speech-provider.js";
import type { TurnDetectionSession } from "../../turn-detection-provider.js";
import { getLocalSpeechModelDir, type LocalSttModelId, type LocalTtsModelId } from "./models.js";
import {
  getLocalSttEngine,
  getLocalTtsEngine,
  resolveLocalSttLanguage,
} from "./sherpa/model-catalog.js";
import { SherpaOfflineRecognizerEngine } from "./sherpa/sherpa-offline-recognizer.js";
import type { SherpaOnnxNodeModule } from "./sherpa/sherpa-onnx-node-loader.js";
import { SherpaParakeetRealtimeTranscriptionSession } from "./sherpa/sherpa-parakeet-realtime-session.js";
import { SherpaOnnxTTS } from "./sherpa/sherpa-tts.js";
import { SherpaOnnxParakeetSTT } from "./sherpa/sherpa-parakeet-stt.js";
import {
  ensureSileroVadModel,
  SherpaSileroTurnDetectionProvider,
} from "./sherpa/silero-vad-provider.js";
import { bufferToWorkerBytes, workerBytesToBuffer } from "./worker-bytes.js";
import { WorkerModelsDirScope } from "./worker-paths.js";
import type {
  LocalSpeechWorkerConfig,
  LocalSpeechWorkerRequest,
  LocalSpeechWorkerToParentMessage,
} from "./worker-protocol.js";

type LocalSttEngine = SherpaOfflineRecognizerEngine;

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

export interface LocalSpeechWorkerRuntimeOptions {
  logger: pino.Logger;
  sendToParent: (message: LocalSpeechWorkerToParentMessage) => void;
  loadNative?: () => SherpaOnnxNodeModule;
  fileExists?: (filePath: string) => boolean;
  mkdirSync?: (target: string, options: { recursive: boolean }) => void;
  chdir?: (target: string) => void;
  ensureVadModel?: (modelsDir: string, logger: pino.Logger) => Promise<string>;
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

function sttEngineKey(modelsDir: string, modelId: LocalSttModelId): string {
  return `${modelsDir}:${modelId}`;
}

function ttsKey(modelsDir: string, config: LocalSpeechWorkerConfig): string {
  return [
    modelsDir,
    config.voiceTtsModel,
    config.voiceTtsSpeakerId ?? 0,
    config.voiceTtsSpeed ?? 1,
  ].join(":");
}

export class LocalSpeechWorkerRuntime {
  private readonly logger: pino.Logger;
  private readonly sendToParent: (message: LocalSpeechWorkerToParentMessage) => void;
  private readonly loadNative?: () => SherpaOnnxNodeModule;
  private readonly fileExists?: (filePath: string) => boolean;
  private readonly ensureVadModel: (modelsDir: string, logger: pino.Logger) => Promise<string>;
  private readonly workerPaths: WorkerModelsDirScope;

  private readonly sttEngines = new Map<string, LocalSttEngine>();
  private readonly sttProviders = new Map<string, SherpaOnnxParakeetSTT>();
  private readonly ttsProviders = new Map<string, SherpaOnnxTTS>();
  private readonly sessions = new Map<
    string,
    StreamingTranscriptionSession | TurnDetectionSession
  >();
  private readonly unsubscribeBySessionId = new Map<string, Array<() => void>>();

  constructor(options: LocalSpeechWorkerRuntimeOptions) {
    this.logger = options.logger;
    this.sendToParent = options.sendToParent;
    this.loadNative = options.loadNative;
    this.fileExists = options.fileExists;
    this.ensureVadModel = options.ensureVadModel ?? ensureSileroVadModel;
    this.workerPaths = new WorkerModelsDirScope({
      mkdirSync: options.mkdirSync,
      chdir: options.chdir,
    });
  }

  async handleMessage(message: LocalSpeechWorkerRequest): Promise<void> {
    try {
      await this.handleRequest(message);
    } catch (error: unknown) {
      this.sendToParent({
        type: "response",
        requestId: message.requestId,
        ok: false,
        error: error instanceof Error ? error.message : "Local speech worker request failed",
      });
    }
  }

  async handleRequest(message: LocalSpeechWorkerRequest): Promise<void> {
    if (message.type === "tts.synthesize") {
      const modelsDir = this.workerPaths.enterModelsDir(message.config.modelsDir);
      const result = await this.getTtsProvider(modelsDir, message.config).synthesizeSpeech(
        message.text,
      );
      const chunks: Buffer[] = [];
      for await (const chunk of result.stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      this.sendOk(message.requestId, {
        audio: bufferToWorkerBytes(Buffer.concat(chunks)),
        format: result.format,
      });
      return;
    }

    if (message.type === "stt.transcribe") {
      const modelsDir = this.workerPaths.enterModelsDir(message.config.modelsDir);
      const language = resolveLocalSttLanguage(
        sttModelId(message.config, message.model),
        message.config.sttLanguages?.[message.model],
      );
      const result = await this.getSttProvider(
        modelsDir,
        message.config,
        message.model,
      ).transcribeAudio(workerBytesToBuffer(message.audio), message.format, language);
      this.sendOk(message.requestId, result);
      return;
    }

    if (message.type === "session.create") {
      const result = await this.createSession(message);
      this.sendOk(message.requestId, result);
      return;
    }

    this.handleSessionRequest(message);
  }

  dispose(): void {
    for (const sessionId of Array.from(this.sessions.keys())) {
      this.cleanupSession(sessionId);
    }
    for (const tts of this.ttsProviders.values()) {
      try {
        tts.free();
      } catch {
        // ignore
      }
    }
    for (const engine of this.sttEngines.values()) {
      engine.free();
    }
  }

  private getSttEngine(
    modelsDir: string,
    config: LocalSpeechWorkerConfig,
    model: "voice" | "dictation",
  ): LocalSttEngine {
    const modelId = sttModelId(config, model);
    const key = sttEngineKey(modelsDir, modelId);
    const existing = this.sttEngines.get(key);
    if (existing) {
      return existing;
    }
    const modelDir = this.workerPaths.resolveRelative(
      modelsDir,
      getLocalSpeechModelDir(modelsDir, modelId),
    );
    const created = new SherpaOfflineRecognizerEngine(
      {
        modelDir,
        engine: getLocalSttEngine(modelId),
        numThreads: 2,
        debug: 0,
        loadNative: this.loadNative,
        fileExists: this.fileExists,
      },
      this.logger,
    );
    this.sttEngines.set(key, created);
    return created;
  }

  private getSttProvider(
    modelsDir: string,
    config: LocalSpeechWorkerConfig,
    model: "voice" | "dictation",
  ): SherpaOnnxParakeetSTT {
    const modelId = sttModelId(config, model);
    const key = sttEngineKey(modelsDir, modelId);
    const existing = this.sttProviders.get(key);
    if (existing) {
      return existing;
    }
    const created = new SherpaOnnxParakeetSTT(
      { engine: this.getSttEngine(modelsDir, config, model) },
      this.logger,
    );
    this.sttProviders.set(key, created);
    return created;
  }

  private getTtsProvider(modelsDir: string, config: LocalSpeechWorkerConfig): SherpaOnnxTTS {
    const key = ttsKey(modelsDir, config);
    const existing = this.ttsProviders.get(key);
    if (existing) {
      return existing;
    }
    const modelId = ttsModelId(config);
    const modelDir = this.workerPaths.resolveRelative(
      modelsDir,
      getLocalSpeechModelDir(modelsDir, modelId),
    );
    const created = new SherpaOnnxTTS(
      {
        modelId,
        modelDir,
        engine: getLocalTtsEngine(modelId),
        speakerId: config.voiceTtsSpeakerId,
        speed: config.voiceTtsSpeed,
        loadNative: this.loadNative,
        fileExists: this.fileExists,
      },
      this.logger,
    );
    this.ttsProviders.set(key, created);
    return created;
  }

  private cleanupSession(sessionId: string): void {
    const unsubscribe = this.unsubscribeBySessionId.get(sessionId);
    if (unsubscribe) {
      for (const fn of unsubscribe) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    }
    this.unsubscribeBySessionId.delete(sessionId);
    const session = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    try {
      session?.close();
    } catch {
      // ignore
    }
  }

  private trackTranscriptionSession(
    sessionId: string,
    session: StreamingTranscriptionSession,
  ): void {
    session.on("committed", (payload) => {
      this.sendToParent({ type: "session.committed", sessionId, payload });
    });
    session.on("transcript", (payload) => {
      this.sendToParent({ type: "session.transcript", sessionId, payload });
    });
    session.on("error", (err) => {
      this.sendToParent({
        type: "session.error",
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    this.unsubscribeBySessionId.set(sessionId, []);
  }

  private trackTurnDetectionSession(sessionId: string, session: TurnDetectionSession): void {
    session.on("speech_started", () => {
      this.sendToParent({ type: "session.speech_started", sessionId });
    });
    session.on("speech_stopped", () => {
      this.sendToParent({ type: "session.speech_stopped", sessionId });
    });
    session.on("error", (err) => {
      this.sendToParent({
        type: "session.error",
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    this.unsubscribeBySessionId.set(sessionId, []);
  }

  private async createDetector(
    config: LocalSpeechWorkerConfig,
    confirmMs?: number,
  ): Promise<TurnDetectionSession> {
    let modelPath: string | undefined;
    try {
      const modelsDir = this.workerPaths.enterModelsDir(config.modelsDir);
      const provisionedPath = await this.ensureVadModel(modelsDir, this.logger);
      modelPath = this.workerPaths.resolveRelative(modelsDir, provisionedPath);
    } catch (err) {
      this.logger.warn({ err }, "Failed to provision Silero VAD model, falling back to bundled");
    }
    const provider = new SherpaSileroTurnDetectionProvider(
      { modelPath, confirmMs, loadNative: this.loadNative },
      this.logger,
    );
    return provider.createSession({ logger: this.logger });
  }

  private async createSession(
    message: Extract<LocalSpeechWorkerRequest, { type: "session.create" }>,
  ): Promise<{ requiredSampleRate: number }> {
    this.cleanupSession(message.sessionId);

    if (message.kind === "vad") {
      const session = await this.createDetector(message.config);
      this.trackTurnDetectionSession(message.sessionId, session);
      await session.connect();
      this.sessions.set(message.sessionId, session);
      return { requiredSampleRate: session.requiredSampleRate };
    }

    const modelsDir = this.workerPaths.enterModelsDir(message.config.modelsDir);
    const model = message.kind === "voiceStt" ? "voice" : "dictation";
    const modelId = sttModelId(message.config, model);
    // The local provider is rebuilt when settings change. An open WebSocket may still
    // supply the language from before the change, including after clearing the field.
    const { sttLanguages } = message.config;
    const language = resolveLocalSttLanguage(
      modelId,
      sttLanguages ? sttLanguages[model] : message.language,
    );
    const engine = this.getSttEngine(modelsDir, message.config, model);
    // Cohere invents words on silence and clicks. Dictation only needs to know
    // whether speech occurred, so skip the extra delay used for voice interruptions.
    const detector =
      message.kind === "dictationStt" && getLocalSttEngine(modelId).family === "cohere_transcribe"
        ? await this.createDetector(message.config, 0)
        : undefined;
    const session =
      message.kind === "voiceStt"
        ? this.getSttProvider(modelsDir, message.config, "voice").createSession({
            logger: this.logger,
            language,
          })
        : new SherpaParakeetRealtimeTranscriptionSession({ engine, language, detector });
    this.trackTranscriptionSession(message.sessionId, session);
    await session.connect();
    this.sessions.set(message.sessionId, session);
    return { requiredSampleRate: session.requiredSampleRate };
  }

  private sendOk(requestId: string, result?: unknown): void {
    this.sendToParent({ type: "response", requestId, ok: true, result });
  }

  private handleSessionRequest(message: LocalSpeechWorkerSessionRequest): void {
    if (message.type === "session.close") {
      this.cleanupSession(message.sessionId);
      this.sendOk(message.requestId);
      return;
    }

    const session = this.sessions.get(message.sessionId);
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
    this.sendOk(message.requestId);
  }
}
