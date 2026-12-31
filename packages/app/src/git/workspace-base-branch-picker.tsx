import { useCallback, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import GitBranch from "lucide-react-native/icons/git-branch";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useHostQuery } from "@/data/host-query";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import { Combobox, ComboboxItem, type ComboboxProps } from "@/components/ui/combobox";
import {
  ToolbarLabelSelectTrigger,
  toolbarLabelTriggerFrameStyle,
  toolbarLabelTriggerTextStyle,
} from "@/components/ui/toolbar-label-trigger";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Button } from "@/components/ui/button";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { invalidateCheckoutGitQueriesForClient } from "./query-keys";
import { workspaceBaseBranchLabel } from "./workspace-base-branch-label";

interface Props {
  serverId: string;
  workspaceId?: string | null;
  cwd: string;
  baseRef: string;
  /** The checkout has origin, so a local base needs telling apart from origin's branch. */
  hasRemote: boolean;
  /** Nothing follows the picker in its row. */
  endsRow: boolean;
}

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedGitBranch = withUnistyles(GitBranch);
const mutedColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function refLabel(ref: string): string {
  return ref.replace(/^refs\/(heads|remotes)\//, "");
}

export function WorkspaceBaseBranchPicker({
  serverId,
  workspaceId,
  cwd,
  baseRef,
  hasRemote,
  endsRow,
}: Props) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  // COMPAT(workspaceBaseBranch): added after v0.11.2, remove gate after 2027-10-14.
  const supported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.workspaceBaseBranch === true,
  );
  const queryClient = useQueryClient();
  const anchorRef = useRef<View>(null);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const query = useDebouncedValue(search, 200);
  const branches = useHostQuery({
    serverId,
    queryKey: ["workspaceBaseBranches", serverId, cwd, query],
    read: async (hostClient) => {
      const result = await hostClient.getBranchSuggestions({
        cwd,
        refMode: "exact",
        query,
        limit: 200,
      });
      if (result.error) throw new Error(result.error);
      return result.branches;
    },
    enabled: open && supported,
    retry: false,
    dataShape: "value",
    staleTimeMs: 0,
  });
  const mutation = useMutation({
    mutationFn: async (ref: string) => {
      if (!client || !workspaceId) throw new Error(t("common.errors.daemonClientUnavailable"));
      return client.setWorkspaceBaseBranch({ workspaceId, baseRef: ref });
    },
    onSuccess: async () => {
      setOpen(false);
      await invalidateCheckoutGitQueriesForClient(queryClient, { serverId, cwd });
    },
  });
  const options = useMemo(
    () => (branches.data ?? []).map((ref) => ({ id: ref, label: refLabel(ref) })),
    [branches.data],
  );
  const error = mutation.error ?? branches.error;
  const title = t("workspace.git.diff.baseBranch.title");
  const label = t("workspace.git.diff.baseBranch.comparedTo", {
    baseRef: workspaceBaseBranchLabel(baseRef, { hasRemote }),
  });

  const { reset, mutate, isPending } = mutation;
  const { refetch, isError } = branches;
  const handleOpen = useCallback(() => {
    reset();
    setSearch("");
    setOpen(true);
  }, [reset]);
  const handleSelect = useCallback(
    (ref: string) => {
      if (!isPending) mutate(ref);
    },
    [isPending, mutate],
  );
  const handleRetry = useCallback(() => {
    void refetch();
  }, [refetch]);
  const branchIcon = useMemo(() => <ThemedGitBranch size={14} uniProps={mutedColor} />, []);
  const renderOption = useCallback<NonNullable<ComboboxProps["renderOption"]>>(
    ({ option, selected, active, onPress }) => (
      <ComboboxItem
        label={option.label}
        leadingSlot={branchIcon}
        selected={selected}
        active={active}
        onPress={onPress}
        disabled={isPending}
      />
    ),
    [isPending, branchIcon],
  );
  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        {isPending ? <ThemedLoadingSpinner size="small" uniProps={mutedColor} /> : null}
        {error ? (
          <Text accessibilityRole="alert" testID="workspace-base-branch-error" style={styles.error}>
            {error.message}
          </Text>
        ) : null}
        {isError ? (
          <Button variant="outline" onPress={handleRetry}>
            {t("common.actions.retry")}
          </Button>
        ) : null}
      </View>
    ),
    [t, isPending, error, isError, handleRetry],
  );

  if (!supported || !workspaceId) {
    return (
      <View style={[toolbarLabelTriggerFrameStyle({ endsRow }), styles.anchor]}>
        <Text style={toolbarLabelTriggerTextStyle(false)} numberOfLines={1}>
          {label}
        </Text>
      </View>
    );
  }

  return (
    <View ref={anchorRef} collapsable={false} style={styles.anchor}>
      <ToolbarLabelSelectTrigger
        testID="workspace-base-branch-trigger"
        label={label}
        open={open}
        endsRow={endsRow}
        disabled={!connected || mutation.isPending}
        accessibilityRole="button"
        accessibilityLabel={title}
        onPress={handleOpen}
      />
      <Combobox
        options={options}
        value={baseRef}
        onSelect={handleSelect}
        keepOpenOnSelect
        searchable
        onSearchQueryChange={setSearch}
        searchPlaceholder={t("branchSwitcher.searchPlaceholder")}
        emptyText={branches.isFetching ? t("common.states.loading") : t("branchSwitcher.empty")}
        title={title}
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        desktopPlacement="bottom-end"
        desktopPreventInitialFlash
        desktopMinWidth={300}
        renderOption={renderOption}
        footer={error || isPending ? footer : undefined}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // The view menu and the diff stat keep their width, so a long base is what truncates.
  anchor: { flexShrink: 1, minWidth: 0 },
  footer: { padding: theme.spacing[3], gap: theme.spacing[2] },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.sm },
}));
