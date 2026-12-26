import { useCallback, useRef, useState } from "react";
import { toErrorMessage } from "@/utils/error-messages";
import { type ProviderSettingsWriter, type SettingValue } from "./instance-settings";

/**
 * Writes one field's value. A control takes another choice while one is pending, so only the latest
 * write speaks: `error` is the host's reason for refusing it, and `write` resolves to true when the
 * host stored it and nothing newer replaced it.
 */
export function useValueWrite(key: string, writer: ProviderSettingsWriter) {
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const write = useCallback(
    async (value: SettingValue | undefined) => {
      const attempt = ++latest.current;
      setError(null);
      try {
        await writer.saveValue(key, value);
        return attempt === latest.current;
      } catch (failure) {
        if (attempt === latest.current) setError(toErrorMessage(failure));
        return false;
      }
    },
    [key, writer],
  );
  const dismissError = useCallback(() => setError(null), []);
  return { error, write, dismissError };
}
