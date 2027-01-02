import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { useOpenAddHost } from "@/hosts/add-host";
import { Modal } from "@/components/ui/modal";
import { createElement, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, ScrollView, Text, View, type PressableStateCallbackType } from "react-native";
import { SearchField } from "@/components/ui/search-field";
import {
  registerActiveOptionNode,
  scrollActiveOptionIntoView,
} from "@/components/ui/scroll-active-option";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { create } from "zustand";
import { StyleSheet } from "react-native-unistyles";
import { HostStatusDot } from "@/components/host-status-dot";
import { isWeb } from "@/constants/platform";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { resolveHostIcon, selectDetectedMachineIcon } from "@/hosts/appearance";
import { HostConnectionLine, HostIconGlyph, HostLatencyLabel } from "@/hosts/host-icon";
import { OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { orderHostsLocalFirst, type HostProfile } from "@/types/host-connection";

type HostFilter = (host: HostProfile) => boolean;
type HostChoiceHandler = (serverId: string) => void | Promise<void>;

export interface ChooseHostInput {
  title?: string;
  filter?: HostFilter;
  requireExplicitChoice?: boolean;
  onChooseHost: HostChoiceHandler;
  onDismiss?: () => void;
  onNoHosts?: () => void;
}

interface HostChoiceRequest {
  id: number;
  title: string;
  serverIds: string[];
  onChooseHost: HostChoiceHandler;
  onDismiss?: () => void;
}

interface HostChooserState {
  request: HostChoiceRequest | null;
  open: (request: Omit<HostChoiceRequest, "id">) => void;
  close: () => void;
}

let nextRequestId = 1;

const useHostChooserStore = create<HostChooserState>((set) => ({
  request: null,
  open: (request) => {
    set({ request: { ...request, id: nextRequestId++ } });
  },
  close: () => set({ request: null }),
}));

function matchesHostQuery(host: HostProfile, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return (
    host.label.toLowerCase().includes(normalized) ||
    host.serverId.toLowerCase().includes(normalized)
  );
}

export function useHostChooser() {
  const openAddHost = useOpenAddHost();
  const hosts = useHosts();
  const localServerId = useLocalDaemonServerId();
  const open = useHostChooserStore((state) => state.open);

  return useCallback(
    (input: ChooseHostInput) => {
      const availableHosts = orderHostsLocalFirst(hosts, localServerId).filter(
        input.filter ?? (() => true),
      );

      if (availableHosts.length === 0) {
        if (input.onNoHosts) {
          input.onNoHosts();
        } else {
          openAddHost({ onDismiss: input.onDismiss });
        }
        return false;
      }

      if (availableHosts.length === 1 && !input.requireExplicitChoice) {
        void input.onChooseHost(availableHosts[0].serverId);
        return true;
      }

      open({
        title: input.title ?? "Choose host",
        serverIds: availableHosts.map((host) => host.serverId),
        onChooseHost: input.onChooseHost,
        onDismiss: input.onDismiss,
      });
      return true;
    },
    [hosts, localServerId, open, openAddHost],
  );
}

function HostChooserRow({
  rowId,
  host,
  active,
  onChooseHost,
}: {
  rowId: string;
  host: HostProfile;
  active: boolean;
  onChooseHost: (serverId: string) => void;
}) {
  const detectedMachineKind = useSessionStore((state) =>
    selectDetectedMachineIcon(state.sessions[host.serverId]?.serverInfo),
  );
  const resolvedIcon = resolveHostIcon({ appearance: host.appearance, detectedMachineKind });
  const [hovered, setHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setHovered(true), []);
  const handlePointerLeave = useCallback(() => setHovered(false), []);
  const handlePress = useCallback(() => onChooseHost(host.serverId), [host.serverId, onChooseHost]);
  const rowRef = useCallback(
    (node: unknown) => {
      registerActiveOptionNode(rowId, node);
    },
    [rowId],
  );
  const rowStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.row,
      (active || hovered || pressed) && styles.rowActive,
    ],
    [active, hovered],
  );

  return (
    <View
      ref={rowRef}
      role={isWeb ? "none" : undefined}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <Pressable
        nativeID={rowId}
        tabIndex={isWeb ? -1 : undefined}
        role={isWeb ? "option" : undefined}
        accessibilityRole={isWeb ? undefined : "button"}
        aria-selected={active}
        onPress={handlePress}
        style={rowStyle}
        testID={`host-chooser-row-${host.serverId}`}
      >
        <View style={styles.rowIconSlot}>
          <HostStatusDot serverId={host.serverId} />
        </View>
        <View style={styles.rowText}>
          <View style={styles.rowHeader}>
            <HostIconGlyph
              icon={resolvedIcon}
              color={host.appearance.color}
              size={14}
              style={styles.rowGlyph}
            />
            <Text style={styles.rowTitle} numberOfLines={1}>
              {host.label}
            </Text>
          </View>
          <HostConnectionLine serverId={host.serverId} />
        </View>
        <View style={styles.rowTrailing}>
          <HostLatencyLabel serverId={host.serverId} />
        </View>
      </Pressable>
    </View>
  );
}

export function HostChooserModal() {
  const { t } = useTranslation();
  const hosts = useHosts();
  const request = useHostChooserStore((state) => state.request);
  const close = useHostChooserStore((state) => state.close);
  const inputRef = useRef<EditingTextInputHandle>(null);
  const resultsScrollRef = useRef<ScrollView>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const modalLayer = useGlobalOverlayLayer("modal", request != null);
  const rowIdPrefix = useId();

  const requestHosts = useMemo(() => {
    if (!request) return [];
    const hostByServerId = new Map(hosts.map((host) => [host.serverId, host] as const));
    return request.serverIds.flatMap((serverId) => {
      const host = hostByServerId.get(serverId);
      return host ? [host] : [];
    });
  }, [hosts, request]);

  const options = useMemo(
    () => requestHosts.filter((host) => matchesHostQuery(host, query)),
    [query, requestHosts],
  );
  const activeOptionIndex = options.length === 0 ? 0 : Math.min(activeIndex, options.length - 1);

  useEffect(() => {
    if (!request) return;
    getHostRuntimeStore().refreshActiveLatencies(request.serverIds);
    inputRef.current?.replaceText("");
    setQuery("");
    setActiveIndex(0);
    const id = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(id);
  }, [request]);

  const handleQueryChange = useCallback((value: string) => {
    setQuery(value);
    setActiveIndex(0);
  }, []);

  const dismiss = useCallback(() => {
    const currentRequest = request;
    close();
    currentRequest?.onDismiss?.();
  }, [close, request]);

  const chooseHost = useCallback(
    (serverId: string) => {
      const currentRequest = request;
      close();
      if (!currentRequest) return;
      void currentRequest.onChooseHost(serverId);
    },
    [close, request],
  );

  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (
        event.key !== "ArrowDown" &&
        event.key !== "ArrowUp" &&
        event.key !== "Enter" &&
        event.key !== "Escape"
      ) {
        return false;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        dismiss();
        return true;
      }

      if (event.key === "Enter") {
        const host = options[activeOptionIndex];
        if (!host) return false;
        event.preventDefault();
        chooseHost(host.serverId);
        return true;
      }

      if (options.length === 0) return false;
      event.preventDefault();
      const next = event.key === "ArrowDown" ? activeOptionIndex + 1 : activeOptionIndex - 1;
      if (next < 0) {
        setActiveIndex(options.length - 1);
        return true;
      }
      if (next >= options.length) {
        setActiveIndex(0);
        return true;
      }
      setActiveIndex(next);
      return true;
    },
    [activeOptionIndex, chooseHost, dismiss, options],
  );
  const overlayHandle = useOverlayRegistration({
    keys: ["Escape", "Enter", "ArrowUp", "ArrowDown"],
    active: request != null,
    layer: modalLayer,
    onKeyDown: handleOverlayKeyDown,
  });

  const listboxId = `${rowIdPrefix}-listbox`;
  const activeRowId = options.length > 0 ? `${rowIdPrefix}-row-${activeOptionIndex}` : undefined;
  useEffect(() => {
    if (!request) return;
    scrollActiveOptionIntoView(resultsScrollRef, activeRowId);
  }, [activeRowId, request]);

  if (!request) return null;

  const optionRows = options.map((host, index) => (
    <HostChooserRow
      key={host.serverId}
      rowId={`${rowIdPrefix}-row-${index}`}
      host={host}
      active={index === activeOptionIndex}
      onChooseHost={chooseHost}
    />
  ));

  let renderedOptionRows: React.ReactNode = optionRows;
  if (isWeb) {
    renderedOptionRows = createElement(
      "div",
      { id: listboxId, role: "listbox", "aria-label": request.title },
      optionRows,
    );
  }

  const modal = (
    <Modal visible transparent animationType="fade" onRequestClose={dismiss} testID="host-chooser">
      <OverlayLayerProvider layer={modalLayer}>
        <View style={styles.overlay}>
          <Pressable style={styles.backdrop} onPress={dismiss} />
          <View ref={overlayHandle.ref} tabIndex={isWeb ? -1 : undefined} style={styles.panel}>
            <View style={styles.header}>
              <Text style={styles.title}>{request.title}</Text>
              <View style={styles.searchRow}>
                <SearchField
                  ref={inputRef}
                  value={query}
                  onChangeText={handleQueryChange}
                  placeholder={t("hostChooser.searchPlaceholder")}
                  clearAccessibilityLabel={t("hostChooser.clearSearch")}
                  fullWidth
                  role={isWeb ? "combobox" : undefined}
                  aria-expanded={isWeb ? true : undefined}
                  aria-controls={isWeb ? listboxId : undefined}
                  aria-activedescendant={isWeb ? activeRowId : undefined}
                  testID="host-chooser-search"
                />
              </View>
            </View>
            <ScrollView
              ref={resultsScrollRef}
              style={styles.results}
              contentContainerStyle={styles.resultsContent}
              keyboardShouldPersistTaps="always"
              showsVerticalScrollIndicator={false}
            >
              {options.length === 0 ? (
                <Text style={styles.emptyText}>{t("hostChooser.empty")}</Text>
              ) : null}
              {renderedOptionRows}
            </ScrollView>
          </View>
        </View>
      </OverlayLayerProvider>
    </Modal>
  );

  return createElement(OverlayLayerProvider, { layer: isWeb ? modalLayer : 0 }, modal);
}

const styles = StyleSheet.create((theme) => ({
  overlay: {
    flex: 1,
    justifyContent: "flex-start",
    alignItems: "center",
    paddingTop: theme.spacing[12],
  },
  backdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.5)",
  },
  panel: {
    width: 640,
    maxWidth: "92%",
    maxHeight: "80%",
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface0,
    overflow: "hidden",
    ...theme.shadow.lg,
  },
  header: {
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[4],
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  searchRow: {
    flexDirection: "row",
  },
  results: {
    maxHeight: 420,
  },
  resultsContent: {
    paddingVertical: theme.spacing[2],
  },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[3],
    minHeight: 56,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
  },
  rowActive: {
    backgroundColor: theme.colors.surfaceSelected,
  },
  rowTrailing: {
    flexDirection: "row",
    alignItems: "center",
    height: 20,
    flexShrink: 0,
  },
  rowIconSlot: {
    width: 16,
    height: 20,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  rowText: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  rowHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  rowGlyph: {
    flexShrink: 0,
  },
  rowTitle: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
  },
  rowSubtitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
  },
}));
