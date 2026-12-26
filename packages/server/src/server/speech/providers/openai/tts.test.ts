import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

const { openAiConstructorOptionsMock, speechCreateMock } = vi.hoisted(() => ({
  openAiConstructorOptionsMock: vi.fn(),
  speechCreateMock: vi.fn(),
}));

vi.mock("openai", () => ({
  OpenAI: vi.fn(function OpenAI(options: unknown) {
    openAiConstructorOptionsMock(options);
    return {
      audio: {
        speech: {
          create: speechCreateMock,
        },
      },
    };
  }),
}));

import { OpenAITTS } from "./tts.js";

function createMockSpeechResponse(contentType: string): Response {
  return new Response(new ArrayBuffer(4), { headers: { "Content-Type": contentType } });
}

describe("OpenAITTS", () => {
  afterEach(() => {
    openAiConstructorOptionsMock.mockReset();
    speechCreateMock.mockReset();
  });

  test("passes configured custom baseUrl with org and project isolation", () => {
    const provider = new OpenAITTS(
      { apiKey: "sk-test", baseUrl: "https://speech.example.com/v1" },
      pino({ level: "silent" }),
    );

    expect(provider.getConfig().baseUrl).toBe("https://speech.example.com/v1");
    expect(openAiConstructorOptionsMock).toHaveBeenCalledWith({
      apiKey: "sk-test",
      baseURL: "https://speech.example.com/v1",
      organization: null,
      project: null,
    });
  });

  test("suppresses Authorization, org, and project headers for keyless custom baseUrl", () => {
    const provider = new OpenAITTS(
      { baseUrl: "http://127.0.0.1:8880/v1" },
      pino({ level: "silent" }),
    );

    expect(provider.getConfig().baseUrl).toBe("http://127.0.0.1:8880/v1");

    expect(openAiConstructorOptionsMock).toHaveBeenCalledWith({
      apiKey: "unused",
      baseURL: "http://127.0.0.1:8880/v1",
      defaultHeaders: { Authorization: null },
      organization: null,
      project: null,
    });
  });

  test("preserves PCM sample rate from response Content-Type header", async () => {
    const response = createMockSpeechResponse("audio/pcm;rate=44100;channels=1");
    speechCreateMock.mockResolvedValue(response);
    const provider = new OpenAITTS({ apiKey: "sk-test" }, pino({ level: "silent" }));

    const result = await provider.synthesizeSpeech("hello");

    expect(result.format).toBe("pcm;rate=44100");
  });

  test("returns plain pcm format when Content-Type has no sample rate", async () => {
    const response = createMockSpeechResponse("audio/pcm");
    speechCreateMock.mockResolvedValue(response);
    const provider = new OpenAITTS({ apiKey: "sk-test" }, pino({ level: "silent" }));

    const result = await provider.synthesizeSpeech("hello");

    expect(result.format).toBe("pcm");
  });

  test("does not rewrite non-pcm response formats", async () => {
    const response = createMockSpeechResponse("audio/mpeg;rate=44100");
    speechCreateMock.mockResolvedValue(response);
    const provider = new OpenAITTS(
      { apiKey: "sk-test", responseFormat: "mp3" },
      pino({ level: "silent" }),
    );

    const result = await provider.synthesizeSpeech("hello");

    expect(result.format).toBe("mp3");
  });
});
