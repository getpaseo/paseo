import { useMemo } from "react";
import { useFilePanelAssociations } from "../associations";
import { useAllHostsFilePanels, type FilePanel } from "../panels";
import {
  buildFilePanelSettingsRows,
  groupFilePanelSettingsRows,
  type FilePanelSettingsRow,
} from "./rows";

export interface FilePanelSettings {
  groups: readonly (readonly FilePanelSettingsRow<FilePanel>[])[];
  choose(keys: readonly string[], panelId: string | null): void;
}

/** Settings > Files: the keys worth configuring across every host, and the commands on them. */
export function useFilePanelSettings(): FilePanelSettings {
  const candidates = useAllHostsFilePanels();
  const { associations, remember } = useFilePanelAssociations();
  const groups = useMemo(
    () => groupFilePanelSettingsRows(buildFilePanelSettingsRows({ candidates, associations })),
    [associations, candidates],
  );
  return { groups, choose: remember };
}
