import type { Dictation, DictationOptions } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useDictation as useAppDictation } from "@/hooks/use-dictation";
import type { DictationStatus } from "@/hooks/use-dictation.shared";
import { useIsDictationReady } from "@/hooks/use-is-dictation-ready";
import {
  useHostRuntimeAgentDirectoryStatus,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { usePluginInstallationServerId } from "../installation-provider";

export function dictationState(status: DictationStatus): Dictation["state"] {
  switch (status.kind) {
    case "recording":
    case "paused":
      return "recording";
    case "uploading":
      return "processing";
    default:
      return "idle";
  }
}

/**
 * The composer's dictation without its overlay. A failed upload is not offered for retry: the
 * plugin shows `error` and the user records again.
 */
export function useDictation({ hostId, onTranscript }: DictationOptions): Dictation {
  const { t } = useTranslation();
  const installationServerId = usePluginInstallationServerId();
  const serverId = hostId ?? installationServerId ?? "";
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const agentDirectoryStatus = useHostRuntimeAgentDirectoryStatus(serverId);
  const available = useIsDictationReady({ serverId, isConnected, agentDirectoryStatus });
  if (!serverId) {
    throw new Error("useDictation needs a hostId outside a plugin surface");
  }

  const canStart = useCallback(() => available, [available]);
  const canConfirm = useCallback(() => client?.isConnected ?? false, [client]);
  const dictation = useAppDictation({
    client,
    onTranscript,
    canStart,
    canConfirm,
    enableDuration: true,
  });
  const { status, discardFailedDictation } = dictation;

  // An empty result waits for a decision the plugin has no UI for, and blocks the next start.
  useEffect(() => {
    if (status.kind === "empty") discardFailedDictation();
  }, [discardFailedDictation, status.kind]);

  const startError = dictation.startError ? t(`message.dictation.${dictation.startError}`) : null;
  const error = dictation.error ?? startError;
  return useMemo(
    () => ({
      available,
      state: dictationState(status),
      volume: dictation.volume,
      duration: dictation.duration,
      error,
      start: dictation.startDictation,
      stop: dictation.confirmDictation,
      cancel: dictation.cancelDictation,
    }),
    [
      available,
      dictation.cancelDictation,
      dictation.confirmDictation,
      dictation.duration,
      dictation.startDictation,
      dictation.volume,
      error,
      status,
    ],
  );
}
