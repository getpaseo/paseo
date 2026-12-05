import { Text, View } from "react-native";
import { lazy, Suspense, useMemo } from "react";
import invariant from "tiny-invariant";
import { useTranslation } from "react-i18next";
import { FilePanelLoading } from "@/file-panels/loading";
import { usePaneContext } from "@/panels/pane-context";
import { definePanel } from "@/panels/panel-registry";
import { fileTabLabel } from "@/panels/tab-labels";
import { useWorkspaceDirectory } from "@/stores/session-store-hooks";
import { createMaterialFileIcon } from "@/components/material-file-icon";

// The pane pulls in CodeMirror, so it loads the first time a file tab renders instead of
// shipping in the entry bundle.
const FilePane = lazy(async () => ({ default: (await import("@/file-pane/pane")).FilePane }));

const LOADING_STYLE = { flex: 1, minHeight: 0 } as const;

const LOADING = (
  <View style={LOADING_STYLE}>
    <FilePanelLoading />
  </View>
);

const CENTERED_PADDED_STYLE = {
  flex: 1,
  alignItems: "center",
  justifyContent: "center",
  padding: 16,
} as const;

function useFilePanelDescriptor(target: { kind: "file"; path: string }) {
  const fileName = fileTabLabel(target.path);
  const icon = useMemo(() => createMaterialFileIcon(fileName), [fileName]);
  return {
    label: fileName,
    subtitle: target.path,
    tooltip: target.path,
    titleState: "ready" as const,
    icon,
    statusBucket: null,
  };
}

function FilePanel() {
  const { t } = useTranslation();
  const { serverId, workspaceId, target, panelRevision } = usePaneContext();
  const workspaceDirectory = useWorkspaceDirectory(serverId, workspaceId);
  invariant(target.kind === "file", "FilePanel requires file target");
  if (!workspaceDirectory) {
    return (
      <View style={CENTERED_PADDED_STYLE}>
        <Text>{t("panels.file.directoryMissing")}</Text>
      </View>
    );
  }
  return (
    <Suspense fallback={LOADING}>
      <FilePane
        serverId={serverId}
        workspaceId={workspaceId}
        workspaceRoot={workspaceDirectory}
        location={target}
        navigationRevision={panelRevision ?? 0}
      />
    </Suspense>
  );
}

export const filePanelRegistration = definePanel("file", {
  component: FilePanel,
  useDescriptor: useFilePanelDescriptor,
});
