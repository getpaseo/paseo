import { availableParallelism } from "node:os";

import pino from "pino";

import { resolveLocalSttThreads } from "./stt-threads.js";

import type {
  LocalSpeechWorkerRequest,
  LocalSpeechWorkerToParentMessage,
} from "./worker-protocol.js";
import { LocalSpeechWorkerRuntime } from "./worker-runtime.js";

process.title = "Paseo Voice";

const logger = pino({
  level: process.env.PASEO_LOG_LEVEL ?? "info",
}).child({ module: "speech", component: "local-worker" });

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

const sttThreads = resolveLocalSttThreads({
  env: process.env,
  availableParallelism: availableParallelism(),
});
logger.info({ sttThreads }, "Local speech worker started");

const runtime = new LocalSpeechWorkerRuntime({
  logger,
  sendToParent,
  sttThreads,
});

process.on("message", (message: LocalSpeechWorkerRequest) => {
  void runtime.handleMessage(message);
});

process.once("disconnect", () => {
  ipcClosing = true;
  runtime.dispose();
});
