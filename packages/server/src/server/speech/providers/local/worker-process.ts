import pino from "pino";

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

const runtime = new LocalSpeechWorkerRuntime({
  logger,
  sendToParent,
});

process.on("message", (message: LocalSpeechWorkerRequest) => {
  void runtime.handleMessage(message);
});

process.once("disconnect", () => {
  ipcClosing = true;
  runtime.dispose();
});
