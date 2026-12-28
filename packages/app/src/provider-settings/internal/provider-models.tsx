import Plus from "lucide-react-native/icons/plus";
import Trash2 from "lucide-react-native/icons/trash";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import type { ProviderProfileModel } from "@getpaseo/protocol/provider-config";
import { compareMatchScores, scoreTextFields } from "@getpaseo/protocol/search/text-match";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import {
  SettingsIconButton,
  SettingsIconButtons,
  SettingsRow,
  SettingsSection,
} from "@/components/settings";
import { Button } from "@/components/ui/button";
import { CheckboxRow } from "@/components/ui/checkbox";
import { bySizing, TOUCH_TARGET } from "@/components/ui/control-geometry";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { IndependentScrollBoundary } from "@/components/ui/independent-scroll-boundary";
import { ToolbarButton, paneContentToolbarIconSize } from "@/components/ui/pane-content-toolbar";
import { SearchField } from "@/components/ui/search-field";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import { settingsStyles } from "@/styles/settings";
import type { Theme } from "@/styles/theme";
import {
  resolveProviderDiscoveredModels,
  type ProviderDiscoveredModelsCache,
} from "./discovered-models";
import type { ProviderEntry } from "./provider-config";
import { ProviderRefreshButton, useCheckedLabel, type ProviderRefresh } from "./provider-refresh";
import { arrangeShownFirst, countShownModels } from "./shown-models";
import { useShownModelsEditor, type ShownModelsEditor } from "./use-shown-models";

const ThemedTrash = withUnistyles(Trash2);
const destructiveColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });

function rankModels<T>(items: T[], query: string, fields: (item: T) => string[]): T[] {
  if (!query) return items;
  const scored = items
    .map((item) => ({ item, score: scoreTextFields(query, fields(item)) }))
    .filter(
      (entry): entry is { item: T; score: NonNullable<typeof entry.score> } => entry.score !== null,
    );
  scored.sort((a, b) => compareMatchScores(a.score, b.score));
  return scored.map((entry) => entry.item);
}

/**
 * Keeps the model list at its browsing height while it is searched. A list that shrinks to its
 * matches can leave the page shorter than its scroll position, which slides the search box out
 * from under the cursor.
 */
function useHeightHeldWhileSearching(searching: boolean) {
  const [height, setHeight] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    setHeight(event.nativeEvent.layout.height);
  }, []);
  return { style: searching ? { minHeight: height } : null, onLayout };
}

/**
 * A provider's models: search, the ones it reports, and the ones added by hand. The caller decides
 * whether it appears and whether the provider's own models are listed.
 */
export function ProviderModels({
  serverId,
  entry,
  refresh,
}: {
  serverId: string;
  entry: ProviderEntry;
  /**
   * Lists the models the provider reports, with search and the way to ask for them again. Null for
   * a provider that is not running, which reports none.
   */
  refresh: ProviderRefresh | null;
}) {
  const { t } = useTranslation();
  const provider = entry.provider;
  const discovered = refresh !== null;
  const { config, patchConfig } = useDaemonConfig(serverId);
  const [query, setQuery] = useState("");
  const [addSheetOpen, setAddSheetOpen] = useState(false);
  const [deletingModelId, setDeletingModelId] = useState<string | null>(null);

  const additionalModels = useMemo(
    () => config?.providers?.[provider]?.additionalModels ?? [],
    [config?.providers, provider],
  );
  const loading = entry.status === "loading";
  // A refresh briefly empties the snapshot's models; keep the last list on screen meanwhile.
  const discoveredCacheRef = useRef<ProviderDiscoveredModelsCache | null>(null);
  const { models: discoveredModels, cache } = resolveProviderDiscoveredModels({
    serverId,
    provider,
    currentModels: entry.models,
    providerSnapshotRefreshing: loading,
    previousCache: discoveredCacheRef.current,
  });
  discoveredCacheRef.current = cache;

  const q = query.trim();
  const heldList = useHeightHeldWhileSearching(q !== "");

  // COMPAT(providerShownModels): added in v0.18.1, remove gate after 2027-05-28.
  const curationSupported = useHostFeature(serverId, "providerShownModels");
  const curating = discovered && curationSupported && config !== null;
  const shownEditor = useShownModelsEditor({ provider, config, patchConfig });
  // Shown models list first, but a check never moves a row under the pointer: the order is taken
  // when the page opens, a search ends, or the list is reset, and holds while the user checks.
  const arrangementKey = `${q === "" ? "browse" : "search"}:${curating}:${shownEditor.revision}`;
  const [arrangement, setArrangement] = useState({
    key: arrangementKey,
    shownModels: shownEditor.shownModels,
  });
  if (arrangement.key !== arrangementKey) {
    setArrangement({ key: arrangementKey, shownModels: shownEditor.shownModels });
  }
  const filteredDiscovered = useMemo(
    () =>
      q === "" && curating
        ? arrangeShownFirst(discoveredModels, arrangement.shownModels)
        : rankModels(discoveredModels, q, (m) => [m.label, m.id, m.description ?? ""]),
    [arrangement.shownModels, curating, discoveredModels, q],
  );
  const handleOpenAddSheet = useCallback(() => setAddSheetOpen(true), []);
  const handleCloseAddSheet = useCallback(() => setAddSheetOpen(false), []);
  const handleDeleteCustom = useCallback(
    (modelId: string) => {
      setDeletingModelId(modelId);
      void patchConfig({
        providers: {
          [provider]: {
            additionalModels: additionalModels.filter((model) => model.id !== modelId),
          },
        },
      }).finally(() => {
        setDeletingModelId((current) => (current === modelId ? null : current));
      });
    },
    [additionalModels, patchConfig, provider],
  );

  const customTrailing = useMemo(
    () => (
      <View style={styles.headerTrailing}>
        {additionalModels.length > 0 ? (
          <Text style={settingsStyles.sectionHeaderTitle}>{additionalModels.length}</Text>
        ) : null}
        <SettingsIconButtons>
          <SettingsIconButton
            icon={Plus}
            label={t("settings.providers.models.addModel")}
            onPress={handleOpenAddSheet}
            testID="provider-add-model"
          />
        </SettingsIconButtons>
      </View>
    ),
    [additionalModels.length, handleOpenAddSheet, t],
  );

  const discoveredTrailing = useMemo(
    () =>
      refresh ? <DiscoveredTrailing count={discoveredModels.length} refresh={refresh} /> : null,
    [discoveredModels.length, refresh],
  );

  let discoveredBody: React.ReactNode;
  if (discoveredModels.length === 0) {
    discoveredBody = (
      <MutedRow>
        {loading
          ? t("settings.providers.models.loading")
          : t("settings.providers.models.noneDetected")}
      </MutedRow>
    );
  } else if (filteredDiscovered.length === 0) {
    discoveredBody = <MutedRow>{t("settings.providers.models.noSearchMatches")}</MutedRow>;
  } else {
    discoveredBody = filteredDiscovered.map((model, index) =>
      curating ? (
        <ShownModelRow
          key={model.id}
          model={model}
          first={index === 0}
          checked={shownEditor.shownModels.includes(model.id)}
          onToggle={shownEditor.toggle}
        />
      ) : (
        <DiscoveredModelRow key={model.id} model={model} first={index === 0} />
      ),
    );
  }

  let customBody: React.ReactNode;
  if (additionalModels.length === 0) {
    customBody = <MutedRow>{t("settings.providers.models.noCustom")}</MutedRow>;
  } else {
    customBody = additionalModels.map((model, index) => (
      <CustomModelRow
        key={model.id}
        model={model}
        first={index === 0}
        deleting={deletingModelId === model.id}
        onDelete={handleDeleteCustom}
      />
    ));
  }

  return (
    <View>
      <SettingsSection
        title={t("settings.providers.models.custom")}
        trailing={customTrailing}
        testID="provider-custom-models"
      >
        <View style={settingsStyles.card}>{customBody}</View>
      </SettingsSection>
      {discovered ? (
        <SettingsSection
          title={t("settings.providers.models.title")}
          trailing={discoveredTrailing}
          info={curating ? t("settings.providers.models.shownInfo") : undefined}
          testID="provider-model-list"
        >
          <View style={styles.searchRow}>
            <SearchField
              value={query}
              onChangeText={setQuery}
              placeholder={t("settings.providers.models.searchPlaceholder")}
              clearAccessibilityLabel={t("providerCatalog.clearSearch")}
              fullWidth
              testID="provider-settings-search"
            />
          </View>
          <View style={settingsStyles.card}>
            {curating && discoveredModels.length > 0 ? (
              <ShownModelsBar
                count={countShownModels(discoveredModels, shownEditor.shownModels)}
                onReset={shownEditor.reset}
              />
            ) : null}
            {/* A provider can report hundreds of models; the rest of the page stays in reach. */}
            <IndependentScrollBoundary activateOnStart={false}>
              <ScrollView
                // Android scrolls a ScrollView nested in the page or the sheet only with this flag.
                nestedScrollEnabled
                keyboardShouldPersistTaps="handled"
                style={[
                  styles.discoveredList,
                  curating && settingsStyles.rowBorder,
                  heldList.style,
                ]}
                onLayout={heldList.onLayout}
                testID="provider-discovered-models"
              >
                {discoveredBody}
              </ScrollView>
            </IndependentScrollBoundary>
          </View>
        </SettingsSection>
      ) : null}
      <AddCustomModelSheet
        serverId={serverId}
        provider={provider}
        additionalModels={additionalModels}
        visible={addSheetOpen}
        onClose={handleCloseAddSheet}
      />
    </View>
  );
}

/** How many models the provider reports, when it last reported them, and the way to ask again. */
function DiscoveredTrailing({ count, refresh }: { count: number; refresh: ProviderRefresh }) {
  const checked = useCheckedLabel(refresh.checkedAt);
  const facts = [count > 0 ? String(count) : null, checked].filter(Boolean).join(" · ");
  return (
    <View style={styles.headerTrailing}>
      {facts ? (
        <Text style={[settingsStyles.sectionHeaderTitle, styles.headerFacts]} numberOfLines={1}>
          {facts}
        </Text>
      ) : null}
      <SettingsIconButtons>
        <ProviderRefreshButton refresh={refresh} />
      </SettingsIconButtons>
    </View>
  );
}

function MutedRow({ children }: { children: string }) {
  return (
    <View style={styles.modelRow}>
      <Text style={settingsStyles.sectionHeaderTitle}>{children}</Text>
    </View>
  );
}

function DiscoveredModelRow({ model, first }: { model: AgentModelDefinition; first: boolean }) {
  return (
    <View style={[styles.modelRow, !first && settingsStyles.rowBorder]}>
      <ModelRowText model={model} />
    </View>
  );
}

/** How many models pickers show first, and the way back to showing all of them. */
function ShownModelsBar({ count, onReset }: { count: number; onReset: () => void }) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      label={
        count > 0
          ? t("settings.providers.models.shownCount", { count })
          : t("settings.providers.models.allShown")
      }
      testID="provider-shown-models-bar"
    >
      {/* Always drawn, so the first check does not move the list below. */}
      <Button
        variant="secondary"
        onPress={onReset}
        disabled={count === 0}
        accessibilityLabel={t("settings.providers.models.resetShownLabel")}
        testID="provider-shown-models-reset"
      >
        {t("settings.providers.models.resetShown")}
      </Button>
    </SettingsRow>
  );
}

function ShownModelRow({
  model,
  first,
  checked,
  onToggle,
}: {
  model: AgentModelDefinition;
  first: boolean;
  checked: boolean;
  onToggle: ShownModelsEditor["toggle"];
}) {
  const handleToggle = useCallback(() => onToggle(model.id), [model.id, onToggle]);
  return (
    <CheckboxRow
      checked={checked}
      onToggle={handleToggle}
      accessibilityLabel={model.label}
      style={[styles.modelRow, styles.shownModelRow, !first && settingsStyles.rowBorder]}
      testID={`provider-shown-model-${model.id}`}
    >
      <ModelRowText model={model} />
    </CheckboxRow>
  );
}

function ModelRowText({ model }: { model: AgentModelDefinition }) {
  return (
    <>
      <Text style={styles.modelTitle} numberOfLines={1}>
        {model.label}
      </Text>
      <Text style={styles.monoHint} numberOfLines={1} selectable dataSet={CODE_SURFACE_DATASET}>
        {model.id}
      </Text>
      {model.description ? (
        <Text style={styles.descriptionInline} numberOfLines={1}>
          {model.description}
        </Text>
      ) : null}
    </>
  );
}

function CustomModelRow({
  model,
  first,
  deleting,
  onDelete,
}: {
  model: ProviderProfileModel;
  first: boolean;
  deleting: boolean;
  onDelete: (modelId: string) => void;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const handleDelete = useCallback(() => onDelete(model.id), [model.id, onDelete]);

  return (
    <View style={[styles.modelRow, !first && settingsStyles.rowBorder]}>
      <Text style={[styles.modelTitle, styles.customModelText]} numberOfLines={1}>
        {model.label}
      </Text>
      <Text
        style={[styles.monoHint, styles.customModelText]}
        numberOfLines={1}
        selectable
        dataSet={CODE_SURFACE_DATASET}
      >
        {model.id}
      </Text>
      <View style={styles.modelRowFiller} />
      <ToolbarButton
        label={t("settings.providers.models.removeModel", { id: model.id })}
        onPress={handleDelete}
        disabled={deleting}
        compact={compact}
      >
        <ThemedTrash
          size={paneContentToolbarIconSize(compact)}
          uniProps={destructiveColorMapping}
        />
      </ToolbarButton>
    </View>
  );
}

function AddCustomModelSheet({
  serverId,
  provider,
  additionalModels,
  visible,
  onClose,
}: {
  serverId: string;
  provider: string;
  additionalModels: ProviderProfileModel[];
  visible: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { patchConfig } = useDaemonConfig(serverId);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const trimmed = input.trim();
  const canAdd = trimmed.length > 0 && !additionalModels.some((model) => model.id === trimmed);

  useEffect(() => {
    if (!visible) {
      setInput("");
      setError(null);
    }
  }, [visible]);

  const handleAdd = useCallback(() => {
    if (!canAdd) return;
    setError(null);
    setSaving(true);
    void patchConfig({
      providers: {
        [provider]: {
          additionalModels: [...additionalModels, { id: trimmed, label: trimmed }],
        },
      },
    })
      .then(() => onClose())
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : t("settings.providers.models.failedToSave"));
      })
      .finally(() => setSaving(false));
  }, [additionalModels, canAdd, onClose, patchConfig, provider, t, trimmed]);

  const header = useMemo<SheetHeader>(
    () => ({ title: t("settings.providers.models.addCustomTitle") }),
    [t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      desktopMaxWidth={420}
      snapPoints={ADD_SNAP_POINTS}
      testID="add-custom-model-sheet"
    >
      <View style={styles.formGroup}>
        <Field label={t("settings.providers.models.modelId")} error={error}>
          <FormTextInput
            initialValue={input}
            resetKey={`add-custom-${visible}`}
            onChangeText={setInput}
            onSubmitEditing={handleAdd}
            placeholder={t("settings.providers.models.modelIdPlaceholder")}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            invalid={error !== null}
            testID="add-custom-model-input"
          />
        </Field>
        <View style={styles.formActions}>
          <Button variant="secondary" onPress={onClose} disabled={saving}>
            {t("common.actions.cancel")}
          </Button>
          <Button variant="default" onPress={handleAdd} disabled={!canAdd} loading={saving}>
            {saving ? t("settings.providers.models.adding") : t("settings.providers.models.add")}
          </Button>
        </View>
      </View>
    </AdaptiveModalSheet>
  );
}

const ADD_SNAP_POINTS = ["40%"];

const styles = StyleSheet.create((theme) => ({
  // The search field sizes itself along a row.
  searchRow: {
    flexDirection: "row",
  },
  // Nine rows and part of a tenth, so a longer list visibly continues.
  discoveredList: {
    maxHeight: 320,
  },
  headerTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  // The facts give way before the button does.
  headerFacts: {
    flexShrink: 1,
  },
  modelRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    gap: theme.spacing[3],
  },
  // A touch-sized hit area; the row's text keeps its rails.
  shownModelRow: {
    minHeight: bySizing({ touch: TOUCH_TARGET, pointer: 0 }),
  },
  modelTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    flexShrink: 0,
  },
  monoHint: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    color: theme.colors.foregroundMuted,
    flexShrink: 0,
  },
  descriptionInline: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  customModelText: {
    flexShrink: 1,
    minWidth: 0,
  },
  modelRowFiller: {
    flex: 1,
  },
  formGroup: {
    gap: theme.spacing[3],
  },
  formActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
}));
