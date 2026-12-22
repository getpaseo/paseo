import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefCallback,
  type RefObject,
} from "react";
import type { View } from "react-native";
import { useIsFocused } from "expo-router/react-navigation";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { PageScrollHandle } from "@/components/page-layout";
import { SPACING } from "@/styles/theme";
import type { HostSectionSlug, SettingsSectionSlug } from "@/utils/host-routes";

const HIGHLIGHT_MS = 2000;
const REVEAL_TIMEOUT_MS = 10_000;
/** Leaves the row's section title in view above it. */
const SPACE_ABOVE_ROW = SPACING[16];

export type SettingsRevealPage =
  | { scope: "app"; section: SettingsSectionSlug }
  | { scope: "host"; section: HostSectionSlug; serverId: string };

export type SettingsRevealMatch = { kind: "label"; label: string } | { kind: "id"; id: string };

export interface SettingsRevealRequest {
  page: SettingsRevealPage;
  match: SettingsRevealMatch;
  /** Collapsible group to open before the row inside it can mount. */
  expandGroupId?: string;
}

interface SettingsRevealState {
  request: SettingsRevealRequest | null;
}

const revealStore = createStore<SettingsRevealState>(() => ({ request: null }));
let expirationTimer: ReturnType<typeof setTimeout> | null = null;

function clearExpirationTimer(): void {
  if (expirationTimer === null) return;
  clearTimeout(expirationTimer);
  expirationTimer = null;
}

export function clearSettingsRevealIfMatches(request: SettingsRevealRequest): void {
  if (revealStore.getState().request !== request) return;
  clearExpirationTimer();
  revealStore.setState({ request: null });
}

export function requestSettingsReveal(request: SettingsRevealRequest | null): void {
  clearExpirationTimer();
  revealStore.setState({ request });
  if (request === null) return;
  expirationTimer = setTimeout(() => {
    clearSettingsRevealIfMatches(request);
  }, REVEAL_TIMEOUT_MS);
}

export function getPendingSettingsReveal(): SettingsRevealRequest | null {
  return revealStore.getState().request;
}

export function matchesRevealPage(
  requestPage: SettingsRevealPage,
  scopePage: SettingsRevealPage,
): boolean {
  if (requestPage.scope !== scopePage.scope || requestPage.section !== scopePage.section) {
    return false;
  }
  if (requestPage.scope === "app") return true;
  return scopePage.scope === "host" && requestPage.serverId === scopePage.serverId;
}

export function matchesRevealTarget(
  match: SettingsRevealMatch,
  label: string | undefined,
  revealId: string | undefined,
): boolean {
  if (match.kind === "id") return revealId === match.id;
  return match.label === label;
}

interface SettingsRevealScopeValue {
  request: SettingsRevealRequest | null;
  claim: (request: SettingsRevealRequest, view: View) => boolean;
}

const SettingsRevealContext = createContext<SettingsRevealScopeValue | null>(null);

export interface SettingsRevealScroll {
  scrollRef: RefCallback<PageScrollHandle>;
  contentRef: RefObject<View | null>;
  /** Rows above the setting can load after it, which moves it. */
  onContentLayout: () => void;
}

interface SettingsRevealScopeProps {
  page: SettingsRevealPage | null;
  children: (scroll: SettingsRevealScroll) => ReactNode;
}

export function SettingsRevealScope({ page, children }: SettingsRevealScopeProps) {
  const isFocused = useIsFocused();
  const pending = useStore(revealStore, (state) => state.request);
  const pageScrollRef = useRef<PageScrollHandle | null>(null);
  const scrollRef = useCallback((handle: PageScrollHandle | null) => {
    pageScrollRef.current = handle;
  }, []);
  const contentRef = useRef<View | null>(null);
  const claimedRef = useRef<{ request: SettingsRevealRequest; view: View } | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;

  const isForThisPage = page !== null && pending !== null && matchesRevealPage(pending.page, page);
  const request = isFocused && isForThisPage ? pending : null;

  const clearHighlightTimer = useCallback(() => {
    if (highlightTimerRef.current === null) return;
    clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = null;
  }, []);

  const scrollToClaimed = useCallback(() => {
    const claimed = claimedRef.current;
    const content = contentRef.current;
    if (!claimed || !content || !isFocusedRef.current) return;
    claimed.view.measureLayout(content, (_left, top) => {
      if (!isFocusedRef.current) return;
      if (claimedRef.current?.request !== claimed.request) return;
      if (revealStore.getState().request !== claimed.request) return;
      pageScrollRef.current?.scrollTo({ y: Math.max(0, top - SPACE_ABOVE_ROW), animated: false });
    });
  }, []);

  const claim = useCallback(
    (claimedRequest: SettingsRevealRequest, view: View) => {
      if (claimedRef.current?.request === claimedRequest) return false;
      clearHighlightTimer();
      claimedRef.current = { request: claimedRequest, view };
      scrollToClaimed();
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null;
        if (claimedRef.current?.request === claimedRequest) claimedRef.current = null;
        clearSettingsRevealIfMatches(claimedRequest);
      }, HIGHLIGHT_MS);
      return true;
    },
    [clearHighlightTimer, scrollToClaimed],
  );

  // Cancel this visit's request when the user leaves the page before or after it highlights.
  useEffect(() => {
    if (!request) return;
    return () => {
      clearHighlightTimer();
      if (claimedRef.current?.request === request) claimedRef.current = null;
      clearSettingsRevealIfMatches(request);
    };
  }, [clearHighlightTimer, request]);

  const scope = useMemo(() => ({ request, claim }), [claim, request]);
  return (
    <SettingsRevealContext.Provider value={scope}>
      {children({ scrollRef, contentRef, onContentLayout: scrollToClaimed })}
    </SettingsRevealContext.Provider>
  );
}

export interface SettingsRevealTarget {
  ref: RefObject<View | null>;
  isHighlighted: boolean;
}

export function useSettingsRevealTarget(
  label: string | undefined,
  revealId?: string,
): SettingsRevealTarget {
  const scope = useContext(SettingsRevealContext);
  const ref = useRef<View | null>(null);
  const [claimed, setClaimed] = useState<SettingsRevealRequest | null>(null);
  const request = scope?.request ?? null;
  const claim = scope?.claim;

  useLayoutEffect(() => {
    if (!claim || !request || !ref.current) return;
    if (!matchesRevealTarget(request.match, label, revealId)) return;
    if (claim(request, ref.current)) setClaimed(request);
  }, [claim, label, request, revealId]);

  return { ref, isHighlighted: claimed !== null && claimed === request };
}

/** Returns the active reveal request asking `groupId` to expand, or null. */
export function useSettingsRevealExpand(groupId: string | undefined): SettingsRevealRequest | null {
  const scope = useContext(SettingsRevealContext);
  const request = scope?.request ?? null;
  if (!groupId || !request || request.expandGroupId !== groupId) return null;
  return request;
}
