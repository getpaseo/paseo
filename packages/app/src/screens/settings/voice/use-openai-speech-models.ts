import { useEffect, useRef, useState } from "react";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import type { SpeechSiteId } from "./voice-settings";

const INPUT_DEBOUNCE_MS = 300;

export interface UseOpenAiSpeechModelsInput {
  serverId: string;
  siteId: SpeechSiteId;
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  clearApiKey: boolean;
}

/**
 * Discovers model IDs from a custom OpenAI-compatible speech endpoint via the daemon.
 * Uses local effect state instead of React Query so debounced draft inputs—especially
 * unsaved plaintext API keys—are never stored in the global query cache.
 */
export function useOpenAiSpeechModels({
  serverId,
  siteId,
  enabled,
  baseUrl,
  apiKey,
  clearApiKey,
}: UseOpenAiSpeechModelsInput): string[] {
  const client = useHostRuntimeClient(serverId);
  const supported = useHostFeature(serverId, "speechOpenAiModels");
  const [models, setModels] = useState<string[]>([]);
  const requestSeqRef = useRef(0);
  const hasFetchedRef = useRef(false);

  const trimmedBaseUrl = baseUrl.trim();
  const trimmedApiKey = apiKey.trim();
  const initialBaseUrlRef = useRef(trimmedBaseUrl);
  const active = enabled && supported && client !== null;

  useEffect(() => {
    const seq = ++requestSeqRef.current;
    if (!active || !client) {
      setModels((prev) => (prev.length === 0 ? prev : []));
      return;
    }

    setModels((prev) => (prev.length === 0 ? prev : []));

    let cancelled = false;
    const isInitialConfiguredFetch =
      !hasFetchedRef.current && trimmedBaseUrl === initialBaseUrlRef.current;
    const delayMs = isInitialConfiguredFetch ? 0 : INPUT_DEBOUNCE_MS;
    hasFetchedRef.current = true;

    const timer = setTimeout(() => {
      void client
        .listOpenAiSpeechModels({
          siteId,
          baseUrl: trimmedBaseUrl,
          ...(trimmedApiKey ? { apiKey: trimmedApiKey } : {}),
          ...(clearApiKey ? { clearApiKey: true } : {}),
        })
        .then((discovered) => {
          if (cancelled || requestSeqRef.current !== seq) return undefined;
          setModels(discovered);
          return undefined;
        })
        .catch(() => {
          if (cancelled || requestSeqRef.current !== seq) return;
          setModels([]);
        });
    }, delayMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [active, clearApiKey, client, siteId, trimmedApiKey, trimmedBaseUrl]);

  return models;
}
