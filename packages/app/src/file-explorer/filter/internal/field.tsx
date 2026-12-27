import { useCallback, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { SearchField } from "@/components/ui/search-field";
import { isIOS } from "@/constants/platform";
import type { WorkspaceRef } from "@/workspace/ref";
import { useFileFilterStore } from "./store";

export function FileFilterField({ workspace }: { workspace: WorkspaceRef }): ReactElement {
  const { t } = useTranslation();
  const query = useFileFilterStore((state) => state.queryByWorkspaceKey[workspace.key] ?? "");
  const setQuery = useFileFilterStore((state) => state.setQuery);
  const handleChange = useCallback(
    (next: string) => setQuery(workspace, next),
    [setQuery, workspace],
  );

  return (
    <SearchField
      size={isIOS ? "md" : "sm"}
      variant={isIOS ? "card" : "default"}
      fullWidth
      clearOnEscape
      value={query}
      onChangeText={handleChange}
      placeholder={t("workspace.fileExplorer.filter.placeholder")}
      clearAccessibilityLabel={t("workspace.fileExplorer.filter.clear")}
      testID="files-filter-input"
      clearTestID="files-filter-clear"
    />
  );
}
