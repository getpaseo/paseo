import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * An OpenAI-compatible transcription endpoint on loopback. The real daemon sends
 * dictation audio to it, so tests exercise the whole client/daemon path and only
 * the speech recognizer is replaced.
 */
export interface FakeSpeechToText {
  env: Record<string, string>;
  /** Text returned for every transcription request from now on. */
  respondWith(text: string): void;
  requestCount(): number;
  close(): Promise<void>;
}

async function drain(request: IncomingMessage): Promise<void> {
  for await (const _chunk of request) {
    // The audio itself is not inspected.
  }
}

export async function startFakeSpeechToText(): Promise<FakeSpeechToText> {
  let text = "";
  let requests = 0;
  const server: Server = createServer((request, response) => {
    void drain(request).then(() => {
      if (request.method !== "POST" || !request.url?.endsWith("/audio/transcriptions")) {
        response.writeHead(404).end();
        return;
      }
      requests += 1;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ text }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  return {
    env: {
      PASEO_DICTATION_ENABLED: "1",
      PASEO_DICTATION_STT_PROVIDER: "openai",
      PASEO_DICTATION_SILENCE_PEAK_THRESHOLD: "300",
      OPENAI_STT_API_KEY: "local-test",
      OPENAI_STT_BASE_URL: baseUrl,
      OPENAI_API_KEY: "local-test",
      OPENAI_BASE_URL: baseUrl,
    },
    respondWith(next) {
      text = next;
    },
    requestCount: () => requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
