import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { isNative } from "@/constants/platform";
import { WorkspaceTabPresentationResolver } from "@/screens/workspace/workspace-tab-presentation";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import type { WorkspaceRef } from "@/workspace/ref";

function DocumentTitleEffect({
  label,
  titleState,
}: {
  label: string;
  titleState: "ready" | "loading";
}) {
  const { t } = useTranslation();
  useEffect(() => {
    if (isNative || typeof document === "undefined") {
      return;
    }
    const resolvedLabel = label.trim();
    document.title =
      titleState === "loading"
        ? t("workspace.tabs.loading")
        : resolvedLabel || t("workspace.tabs.fallback.workspace");
  }, [label, titleState, t]);

  return null;
}

/** Titles the window after a tab, following the name its panel gives it. */
export function TabDocumentTitle({
  tab,
  workspace,
}: {
  tab: WorkspaceTabDescriptor;
  workspace: WorkspaceRef;
}) {
  return (
    <WorkspaceTabPresentationResolver tab={tab} workspace={workspace}>
      {(presentation) => (
        <DocumentTitleEffect label={presentation.label} titleState={presentation.titleState} />
      )}
    </WorkspaceTabPresentationResolver>
  );
}
