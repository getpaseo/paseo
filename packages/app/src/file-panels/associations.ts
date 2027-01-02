import { useCallback } from "react";
import { useAppSettings } from "@/hooks/use-settings";

export interface FilePanelAssociations {
  /** Selector key (`ext:md`, `name:Dockerfile`) → panel id, device-wide. */
  associations: Readonly<Record<string, string>>;
  /** Updates one selector or a whole group in a single settings write. */
  remember(keys: string | readonly string[], panelId: string | null): void;
}

/** The one reader and writer of the device's file panel associations. */
export function useFilePanelAssociations(): FilePanelAssociations {
  const { settings, updateSettings } = useAppSettings();
  const remember = useCallback(
    (keys: string | readonly string[], panelId: string | null) => {
      void updateSettings((current) => ({
        filePanelAssociations: withAssociations(current.filePanelAssociations, keys, panelId),
      }));
    },
    [updateSettings],
  );
  return { associations: settings.filePanelAssociations, remember };
}

function withAssociations(
  associations: Readonly<Record<string, string>>,
  keys: string | readonly string[],
  panelId: string | null,
): Record<string, string> {
  const next = { ...associations };
  for (const key of typeof keys === "string" ? [keys] : keys) {
    if (panelId === null) delete next[key];
    else next[key] = panelId;
  }
  return next;
}
