import { describe, expect, test } from "vitest";

import type { SessionOutboundMessage } from "../../messages.js";
import {
  listLocalSpeechModels,
  type LocalSpeechModelId,
} from "../../speech/providers/local/models.js";
import {
  LocalSpeechModelInUseError,
  type LocalSpeechModelStatus,
} from "../../speech/speech-runtime.js";
import { SpeechModelsSession } from "./speech-models-session.js";

const [firstModel] = listLocalSpeechModels();

function createSession(
  models: LocalSpeechModelStatus[],
  inUse: LocalSpeechModelId[] = [],
  listOpenAiModels?: (input: {
    siteId: string;
    baseUrl?: string;
    apiKey?: string;
    clearApiKey?: boolean;
  }) => Promise<string[]>,
) {
  const emitted: SessionOutboundMessage[] = [];
  const downloads: LocalSpeechModelId[] = [];
  const session = new SpeechModelsSession({
    emit: (message) => emitted.push(message),
    runtime: {
      listLocalModels: async () => models,
      downloadLocalModel: (modelId) => {
        downloads.push(modelId);
      },
      deleteLocalModel: async (modelId) => {
        if (inUse.includes(modelId)) throw new LocalSpeechModelInUseError(modelId);
      },
    },
    listOpenAiModels,
  });
  return { session, emitted, downloads };
}

describe("SpeechModelsSession", () => {
  test("lists catalog details and download progress before anything is installed", async () => {
    const { session, emitted } = createSession([
      {
        spec: firstModel,
        state: { status: "downloading", receivedBytes: 10, totalBytes: 40 },
        inUse: true,
      },
    ]);

    await session.dispatch({ type: "speech.local_models.list.request", requestId: "r1" });

    expect(emitted).toEqual([
      {
        type: "speech.local_models.list.response",
        payload: {
          requestId: "r1",
          error: null,
          models: [
            {
              id: firstModel.id,
              kind: "stt",
              label: firstModel.label,
              description: firstModel.description,
              languages: [...firstModel.languages],
              downloadSizeBytes: firstModel.downloadSizeBytes,
              isDefault: true,
              inUse: true,
              status: "downloading",
              receivedBytes: 10,
              totalBytes: 40,
            },
          ],
        },
      },
    ]);
  });

  test("rejects a model id outside the catalog without starting a download", () => {
    const { session, emitted, downloads } = createSession([]);

    void session.dispatch({
      type: "speech.local_models.download.request",
      requestId: "r2",
      modelId: "../../etc",
    });

    expect(downloads).toEqual([]);
    expect(emitted).toEqual([
      {
        type: "speech.local_models.download.response",
        payload: { requestId: "r2", error: "Unknown local speech model: ../../etc" },
      },
    ]);
  });

  test("reports why an in-use model cannot be deleted", async () => {
    const { session, emitted } = createSession([], [firstModel.id]);

    await session.dispatch({
      type: "speech.local_models.delete.request",
      requestId: "r3",
      modelId: firstModel.id,
    });

    expect(emitted).toEqual([
      {
        type: "speech.local_models.delete.response",
        payload: { requestId: "r3", error: new LocalSpeechModelInUseError(firstModel.id).message },
      },
    ]);
  });

  test("lists OpenAI-compatible speech models and returns errors cleanly", async () => {
    const requests: unknown[] = [];
    const { session, emitted } = createSession([], [], async (input) => {
      requests.push(input);
      if (input.baseUrl === "http://127.0.0.1:9/v1") throw new Error("HTTP 404");
      return ["voxtral-small-transcribe-3-1"];
    });

    await session.dispatch({
      type: "speech.openai_models.list.request",
      requestId: "r4",
      siteId: "dictation.stt",
      baseUrl: "http://127.0.0.1:18002/v1",
      clearApiKey: true,
    });
    await session.dispatch({
      type: "speech.openai_models.list.request",
      requestId: "r5",
      siteId: "dictation.stt",
      baseUrl: "http://127.0.0.1:9/v1",
    });

    expect(requests[0]).toEqual({
      siteId: "dictation.stt",
      baseUrl: "http://127.0.0.1:18002/v1",
      apiKey: undefined,
      clearApiKey: true,
    });
    expect(emitted).toEqual([
      {
        type: "speech.openai_models.list.response",
        payload: { requestId: "r4", models: ["voxtral-small-transcribe-3-1"], error: null },
      },
      {
        type: "speech.openai_models.list.response",
        payload: { requestId: "r5", models: [], error: "HTTP 404" },
      },
    ]);
  });
});
