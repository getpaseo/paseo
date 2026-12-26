import { DictationStreamError } from "@getpaseo/client";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { DictationTransportClient } from "./transcription-transport";

export type DaemonDictationClientSource = Pick<
  DaemonClient,
  | "isConnected"
  | "startDictationStream"
  | "sendDictationStreamChunk"
  | "finishDictationStream"
  | "cancelDictationStream"
  | "subscribeConnectionStatus"
  | "subscribeRawMessages"
>;

function isDaemonConnectionLost(error: unknown): boolean {
  if (error instanceof DaemonConnectionError && error.code === "DAEMON_CONNECTION_LOST") {
    return true;
  }
  return error instanceof DictationStreamError && isDaemonConnectionLost(error.cause);
}

/**
 * Adapts a DaemonClient to DictationTransportClient, isolating raw wire-frame decoding
 * and SDK-specific disconnect error wrapping behind the transport port.
 */
export function createDaemonDictationTransportClient(
  client: DaemonDictationClientSource,
): DictationTransportClient {
  return {
    get isConnected() {
      return client.isConnected;
    },
    startDictationStream(dictationId, format, options) {
      return client.startDictationStream(dictationId, format, options);
    },
    sendDictationStreamChunk(dictationId, seq, audio, format) {
      return client.sendDictationStreamChunk(dictationId, seq, audio, format);
    },
    finishDictationStream(dictationId, finalSeq) {
      return client.finishDictationStream(dictationId, finalSeq);
    },
    cancelDictationStream(dictationId) {
      client.cancelDictationStream(dictationId);
    },
    subscribeConnectionStatus(listener) {
      return client.subscribeConnectionStatus(listener);
    },
    subscribeStreamEvents(listener) {
      return client.subscribeRawMessages((message) => {
        if (message.type === "dictation_stream_ack") {
          listener({
            type: "ack",
            dictationId: message.payload.dictationId,
            ackSeq: message.payload.ackSeq,
          });
          return;
        }
        if (message.type === "dictation_stream_partial") {
          listener({
            type: "partial",
            dictationId: message.payload.dictationId,
            text: message.payload.text ?? "",
          });
          return;
        }
        if (message.type === "dictation_stream_error") {
          listener({
            type: "error",
            dictationId: message.payload.dictationId,
            error: new DictationStreamError(message.payload.error, message.payload),
          });
        }
      });
    },
    isDisconnectError: isDaemonConnectionLost,
  };
}
