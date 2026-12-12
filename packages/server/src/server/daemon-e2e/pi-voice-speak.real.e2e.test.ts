import { EventEmitter } from "node:events";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import { beforeAll, beforeEach, expect, test } from "vitest";
import pino from "pino";

import { createPaseoDaemon } from "../bootstrap.js";
import type { SpeechService } from "../speech/speech-runtime.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import {
  canRunRealProvider,
  createRealProviderClients,
  getRealProviderConfig,
} from "./real-provider-test-config.js";

process.env.PASEO_SUPERVISED = "0";

let canRun = false;
beforeAll(async () => {
  canRun = await canRunRealProvider("pi");
});
beforeEach((context) => {
  if (!canRun) context.skip();
});

async function getAvailablePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function createFakeVoiceSpeechService(spokenTexts: string[]): SpeechService {
  const ready = {
    enabled: true,
    available: true,
    retryable: false,
    reasonCode: "ready" as const,
    message: "Ready",
    missingModelIds: [],
  };
  return {
    resolveStt: () => ({
      id: "local",
      createSession: () => {
        const session = new EventEmitter();
        return Object.assign(session, {
          requiredSampleRate: 16000,
          async connect() {},
          appendPcm16() {},
          commit() {},
          clear() {},
          close() {},
        });
      },
    }),
    resolveSttLanguage: () => "en",
    resolveTts: () => ({
      async synthesizeSpeech(text: string) {
        spokenTexts.push(text);
        return { stream: Readable.from([Buffer.from("pcm")]), format: "pcm;rate=24000" };
      },
    }),
    resolveTurnDetection: () => ({
      id: "local",
      createSession: () => {
        const session = new EventEmitter();
        return Object.assign(session, {
          requiredSampleRate: 16000,
          async connect() {},
          appendPcm16() {},
          flush() {},
          reset() {},
          close() {},
        });
      },
    }),
    resolveDictationStt: () => null,
    resolveDictationSttLanguage: () => "en",
    getReadiness: () => ({
      voiceFeature: ready,
      realtimeVoice: ready,
      dictation: ready,
      localModels: [],
    }),
    onReadinessChange: () => () => {},
    reconfigure: () => {},
    listLocalModels: async () => [],
    downloadLocalModel: () => {},
    deleteLocalModel: async () => {},
    start: () => {},
    stop: async () => {},
  };
}

test("real Pi agent gets the speak tool when voice mode is armed on an existing session", async () => {
  const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-voice-pi-home-"));
  const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-voice-pi-static-"));
  const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-voice-pi-cwd-"));
  const port = await getAvailablePort();
  const spokenTexts: string[] = [];
  const logger = pino({ level: "silent" });
  const daemon = await createPaseoDaemon(
    {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpInjectIntoAgents: true,
      staticDir,
      mcpDebug: false,
      agentClients: createRealProviderClients(["pi"], logger),
      agentStoragePath: path.join(paseoHome, "agents"),
    },
    logger,
    { speechService: createFakeVoiceSpeechService(spokenTexts) },
  );
  await daemon.start();
  const wsClient = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws` });
  wsClient.on("audio_output", (msg) => {
    if (msg.type === "audio_output" && msg.payload.id) {
      void wsClient.sendSessionMessage({ type: "audio_played", id: msg.payload.id });
    }
  });
  try {
    await wsClient.connect();
    const config = getRealProviderConfig("pi");
    const agent = await daemon.agentManager.createAgent(
      {
        ...config,
        cwd: agentCwd,
      },
      undefined,
      { workspaceId: undefined },
    );
    await daemon.agentManager.runAgent(agent.id, "Reply with the single word READY.");
    await wsClient.setVoiceMode(true, agent.id);
    await daemon.agentManager.runAgent(
      agent.id,
      "Call your speak tool with the text 'hello from voice'. If you have no tool named speak, say NOSPEAK instead.",
    );
    expect(spokenTexts).toEqual(["hello from voice"]);
    await wsClient.setVoiceMode(false, agent.id);
  } finally {
    await wsClient.close();
    await daemon.stop();
    await rm(paseoHome, { recursive: true, force: true });
    await rm(staticDir, { recursive: true, force: true });
    await rm(agentCwd, { recursive: true, force: true });
  }
}, 240_000);
