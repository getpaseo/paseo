import { useCallback, useMemo, type RefObject } from "react";
import { View } from "react-native";
import CircleDot from "lucide-react-native/icons/circle-dot";
import GitPullRequest from "lucide-react-native/icons/git-pull-request";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import type { ForgeSearchItem } from "@getpaseo/protocol/messages";
import type { ComposerAttachment } from "@/attachments/types";
import { Combobox, ComboboxItem, type ComboboxOption } from "@/components/ui/combobox";
import { AfterWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import { findForgeItemByOption, isAttachmentSelectedForForgeItem } from "@/composer/actions";
import { getForgePresentation, type ForgePresentation } from "@/git/forge";
import type { ClientForgeHostSnapshot } from "@/git/client-forge-registry";
import { ICON_SIZE, type Theme } from "@/styles/theme";

const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const ThemedCircleDot = withUnistyles(CircleDot);
const iconForegroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

interface GithubPickerOptionProps {
  label: string;
  testID: string;
  active: boolean;
  selected: boolean;
  kind: ForgeSearchItem["kind"];
  onPress: () => void;
}

function GithubPickerOption({
  label,
  testID,
  active,
  selected,
  kind,
  onPress,
}: GithubPickerOptionProps) {
  const leadingSlot = useMemo(
    () =>
      kind === "change_request" ? (
        <ThemedGitPullRequest size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
      ) : (
        <ThemedCircleDot size={ICON_SIZE.sm} uniProps={iconForegroundMutedMapping} />
      ),
    [kind],
  );
  return (
    <ComboboxItem
      testID={testID}
      label={label}
      selected={selected}
      active={active}
      onPress={onPress}
      leadingSlot={leadingSlot}
    />
  );
}

export interface ComposerGithubPickerProps {
  items: readonly ForgeSearchItem[];
  clientForgeHost: ClientForgeHostSnapshot;
  searchQuery: string;
  searchPending?: boolean;
  emptyText: string;
  selectedAttachments: readonly ComposerAttachment[];
  open: boolean;
  anchorRef: RefObject<View | null>;
  changeRequestContext: ForgePresentation["changeRequestContext"];
  onOpenChange: (open: boolean) => void;
  onSearchQueryChange: (query: string) => void;
  onToggleItem: (item: ForgeSearchItem) => void;
}

export function ComposerGithubPicker(props: ComposerGithubPickerProps) {
  return (
    <AfterWorkspaceSwitch needed={props.open}>
      <GithubCombobox {...props} />
    </AfterWorkspaceSwitch>
  );
}

function GithubCombobox({
  items,
  clientForgeHost,
  searchQuery,
  searchPending = false,
  emptyText,
  selectedAttachments,
  open,
  anchorRef,
  changeRequestContext,
  onOpenChange,
  onSearchQueryChange,
  onToggleItem,
}: ComposerGithubPickerProps) {
  const { t } = useTranslation();
  const trimmedQuery = searchQuery.trim();
  const options: ComboboxOption[] = useMemo(
    () =>
      items.map((item) => {
        const presentation = getForgePresentation(item.forge ?? "github", clientForgeHost);
        const numberPrefix =
          item.kind === "change_request"
            ? presentation.numberPrefix
            : presentation.issueNumberPrefix;
        return {
          id: `${item.kind}:${item.number}`,
          label: `${numberPrefix}${item.number} ${item.title}`,
          description: trimmedQuery,
        };
      }),
    [clientForgeHost, items, trimmedQuery],
  );

  const mutableItems = items as ForgeSearchItem[];

  const handleSelectOption = useCallback(
    (optionId: string) => {
      const item = findForgeItemByOption(mutableItems, optionId);
      if (item) {
        onToggleItem(item);
      }
    },
    [mutableItems, onToggleItem],
  );

  const renderOption = useCallback(
    ({
      option,
      active,
      onPress,
    }: {
      option: ComboboxOption;
      selected: boolean;
      active: boolean;
      onPress: () => void;
    }) => {
      const item = findForgeItemByOption(mutableItems, option.id);
      if (!item) {
        return <View key={option.id} />;
      }
      const selected = isAttachmentSelectedForForgeItem(selectedAttachments, item);
      return (
        <GithubPickerOption
          key={option.id}
          testID={`composer-github-option-${option.id}`}
          label={option.label}
          selected={selected}
          active={active}
          kind={item.kind}
          onPress={onPress}
        />
      );
    },
    [mutableItems, selectedAttachments],
  );

  return (
    <Combobox
      options={options}
      value=""
      onSelect={handleSelectOption}
      keepOpenOnSelect
      searchable
      remoteSearch
      remoteSearchPending={searchPending}
      searchPlaceholder={t("composer.github.searchPlaceholder", {
        context: changeRequestContext,
      })}
      title={t("composer.github.title", {
        context: changeRequestContext,
      })}
      open={open}
      onOpenChange={onOpenChange}
      onSearchQueryChange={onSearchQueryChange}
      desktopPlacement="top-start"
      anchorRef={anchorRef}
      emptyText={emptyText}
      renderOption={renderOption}
    />
  );
}
