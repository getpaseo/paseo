import { requirePluginText } from "@getpaseo/plugin/client/host";
import type { createPluginHosts } from "./hosts";
import { openExternalUrl } from "@/utils/open-external-url";
import * as pluginUiRuntime from "./react-native/ui";
import { useRevealedText } from "@/hooks/use-revealed-text";
import { useSettings } from "./settings/use-settings";
import * as pluginSharedRuntime from "@getpaseo/plugin";
import * as pluginClientRuntime from "@getpaseo/plugin/client";
import * as React from "react";
import * as ReactJsxRuntime from "react/jsx-runtime";
// eslint-disable-next-line no-restricted-imports -- plugin client runtime injects host ReactNative.
import * as ReactNative from "react-native";
// eslint-disable-next-line no-restricted-imports -- plugin bundles receive TanStack's real runtime, not Paseo's query wrappers.
import * as ReactQuery from "@tanstack/react-query";
import * as Zod from "zod";
import { type PluginCleanup } from "@getpaseo/plugin";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  type PluginClientContext,
  type PluginAgentPanelContribution,
  type PluginPanelParamsSchema,
  type PluginWorkspacePanelContribution as WorkspacePanelInput,
  type PluginForgeClientProviderContribution,
  type PluginScreenProps,
  type PluginScreenTitle,
  type PluginText,
  type PluginSurfaceProps,
  type PluginTimelineRendererContribution,
  type PluginTimelineTransformerContribution,
  type PluginNotificationOpenHandler,
  type PluginButtonRegistration,
  type PluginActionContribution,
  type PluginKeybindingContribution,
} from "@getpaseo/plugin/client";
import { normalizeHost } from "@getpaseo/protocol/git-remote";
import type {
  EvaluatedPlugin,
  PluginSidebarSection,
  PluginAttachmentSourceContribution,
  PluginThemeContribution,
  PluginCommandCenterItemContribution,
  PluginClientSlashCommandContribution,
  PluginSidebarContribution,
  PluginScreenContribution,
  PluginSidebarItemContribution,
  PluginWorkspacePanelContribution,
  PluginWorkspaceRowBadgeItemContribution,
  PluginComposerPillItemContribution,
} from "./types";
import type { ComponentType } from "react";
import { parsePluginIcon, parseSerializablePluginIcon } from "./icons";
import { parsePluginThemeContribution } from "./themes/palette";
import { parsePluginMarkdownMatcher } from "./markdown-matchers/contribution";
import { evaluatePluginSource } from "./uncaught-errors";
import { createPluginShortcutRuntime, requireBareId } from "./shortcuts";
import { parseChordString } from "@/keyboard/shortcut-string";
import {
  createPluginSidebarViewController,
  defaultSidebarViewSelectionStore,
  type SidebarViewSelectionStore,
} from "./sidebar-view/selection";
import { emptyPluginContributions } from "./empty-contributions";

const CONTRIBUTION_ID = /^[a-z][a-z0-9-]*$/;
const PANEL_LOCATIONS = ["workspace", "explorer"] as const;
// Exhaustive so that a new item type does not compile until it is marked here.
const TRANSFORMABLE_ITEM_TYPES: Record<AgentTimelineItem["type"], boolean> = {
  user_message: true,
  assistant_message: true,
  reasoning: true,
  tool_call: true,
  todo: true,
  notification: true,
  error: true,
  compaction: true,
  provider_switch: true,
  // Transformers emit plugin rows, so they never receive them.
  plugin: false,
};
const TIMELINE_ITEM_TYPES = new Set(
  Object.entries(TRANSFORMABLE_ITEM_TYPES).flatMap(([type, transformable]) =>
    transformable ? [type] : [],
  ),
);

function normalizePanelLocations(
  panelId: string,
  locations: PluginWorkspacePanelContribution["locations"],
): readonly (typeof PANEL_LOCATIONS)[number][] | null {
  if (locations === undefined) return ["workspace"];
  if (!Array.isArray(locations) || locations.length === 0) {
    throw new Error(`Workspace panel ${panelId} must support at least one location`);
  }
  if (locations.some((location) => typeof location !== "string")) {
    throw new Error(`Workspace panel ${panelId} has invalid location`);
  }
  if (new Set(locations).size !== locations.length) {
    throw new Error(`Workspace panel ${panelId} has duplicate locations`);
  }
  const normalized: (typeof PANEL_LOCATIONS)[number][] = [];
  const unknown: string[] = [];
  for (const location of locations) {
    if (PANEL_LOCATIONS.includes(location as never)) {
      normalized.push(location as (typeof PANEL_LOCATIONS)[number]);
    } else {
      unknown.push(location);
    }
  }
  if (unknown.length > 0) {
    console.warn(
      `[Plugins] Workspace panel ${panelId} ignored unsupported locations: ${unknown.join(", ")}`,
    );
  }
  if (normalized.length === 0) {
    console.warn(`[Plugins] Skipping workspace panel ${panelId}: no supported locations`);
    return null;
  }
  return normalized;
}
const FORGE_ID = /^[a-z0-9][a-z0-9._-]*$/;
const FORGE_COLOR = /^(?:#[0-9a-f]{6}|#[0-9a-f]{8})$/i;
const MAX_FORGE_ICON_PATH_LENGTH = 16_384;

function normalizePanelMinWidth(label: string, minWidth: unknown): number | undefined {
  if (minWidth === undefined) return undefined;
  if (typeof minWidth !== "number" || !Number.isFinite(minWidth) || minWidth <= 0) {
    throw new Error(`${label} minWidth must be a positive finite number`);
  }
  return minWidth;
}

function isComponentType(value: unknown): boolean {
  return (
    typeof value === "function" ||
    (typeof value === "object" && value !== null && "$$typeof" in value)
  );
}

function isFenceLanguageName(name: unknown): name is string {
  return typeof name === "string" && name.trim() !== "";
}

/** A copy of a code block renderer's fence languages. The fence registry decides what they match. */
function requireFenceLanguages(rendererId: string, languages: unknown): string[] {
  // `Array.from` also visits the holes of a sparse array.
  const names: unknown[] = Array.isArray(languages) ? Array.from(languages) : [];
  if (names.length === 0 || !names.every(isFenceLanguageName)) {
    throw new Error(
      `Code block renderer ${rendererId} needs languages: a non-empty array of fence language names`,
    );
  }
  return names;
}

function normalizePluginText(text: import("@getpaseo/plugin/client").PluginText) {
  return typeof text === "string" ? text.trim() : requirePluginText(text);
}

/** Badges count things, so anything that is not a positive whole number means "no badge". */
function normalizeSidebarBadge(badge: number | null | undefined): number | undefined {
  if (typeof badge !== "number" || !Number.isFinite(badge)) return undefined;
  const count = Math.floor(badge);
  return count > 0 ? count : undefined;
}

function requireId(value: string, label: string): string {
  const id = value.trim();
  if (!CONTRIBUTION_ID.test(id)) throw new Error(`Invalid ${label}: ${value}`);
  return id;
}

/** A non-empty string, or a function of the screen's params resolved when the header renders. */
function requireScreenTitle(screenId: string, title: unknown): PluginScreenTitle<PluginText> {
  if (typeof title === "function") return title as PluginScreenTitle<PluginText>;
  try {
    return requirePluginText(title);
  } catch {}
  throw new Error(`Screen ${screenId} needs a title: a non-empty string or a function of params`);
}

function requireForgeId(value: string, label: string): string {
  const id = value.trim();
  if (!FORGE_ID.test(id)) throw new Error(`Invalid ${label}: ${value}`);
  return id;
}

function normalizeForgeDefinition(
  def: PluginForgeClientProviderContribution["definition"],
): PluginForgeClientProviderContribution["definition"] {
  const id = requireForgeId(def.id, "Forge provider id");
  const req = (value: string, label: string) => {
    const trimmed = value.trim();
    if (!trimmed) throw new Error(`Forge provider ${id} has no ${label}`);
    return trimmed;
  };
  const signIn = def.signIn
    ? {
        cli: def.signIn.cli.trim(),
        command: def.signIn.command.trim(),
        hostnameFlag: def.signIn.hostnameFlag?.trim() || undefined,
      }
    : null;
  if (signIn && (!signIn.cli || !signIn.command))
    throw new Error(`Forge provider ${id} has an invalid sign-in recipe`);
  const cloudHosts = def.cloudHosts?.map(normalizeHost);
  if (cloudHosts?.some((h) => !h)) throw new Error(`Forge provider ${id} has an empty cloud host`);
  if (cloudHosts && new Set(cloudHosts).size !== cloudHosts.length)
    throw new Error(`Forge provider ${id} has duplicate cloud hosts`);
  return {
    ...def,
    id,
    displayName: req(def.displayName, "display name"),
    changeRequestAbbrev: req(def.changeRequestAbbrev, "change-request abbreviation"),
    changeRequestNoun: req(def.changeRequestNoun, "change-request noun"),
    changeRequestNumberPrefix: req(def.changeRequestNumberPrefix, "change-request number prefix"),
    issueNumberPrefix: req(def.issueNumberPrefix, "issue number prefix"),
    signIn,
    cloudHosts,
  };
}

function validateForgeGrammar(
  g: PluginForgeClientProviderContribution["urlGrammar"],
  id: string,
): void {
  if (!g) return;
  if (!g.treeInfix.startsWith("/") || !g.blobInfix.startsWith("/"))
    throw new Error(`Forge provider ${id} URL infix must start with /`);
  if (g.changeRequestChecksSuffix && !g.changeRequestChecksSuffix.startsWith("/"))
    throw new Error(`Forge provider ${id} checks URL suffix must start with /`);
  for (const ref of g.referencePaths ?? []) {
    if (ref.kind !== "change_request" && ref.kind !== "issue")
      throw new Error(`Forge provider ${id} has an invalid reference path kind`);
    if (!ref.infix.startsWith("/") || !ref.infix.endsWith("/"))
      throw new Error(`Forge provider ${id} reference path infix must start and end with /`);
  }
}

function validateForgeView(v: PluginForgeClientProviderContribution["view"], id: string): void {
  if (!v) return;
  const { icon, brandColor } = v;
  const ok =
    icon.kind === "svg-path" &&
    icon.viewBox.length === 4 &&
    icon.viewBox.every(Number.isFinite) &&
    icon.viewBox[2] > 0 &&
    icon.viewBox[3] > 0 &&
    icon.path.trim().length > 0 &&
    icon.path.length <= MAX_FORGE_ICON_PATH_LENGTH;
  if (!ok) throw new Error(`Forge provider ${id} has an invalid SVG path icon`);
  if (brandColor && (!FORGE_COLOR.test(brandColor.light) || !FORGE_COLOR.test(brandColor.dark)))
    throw new Error(`Forge provider ${id} has invalid brand colors`);
}

function normalizeForgeClientProvider(
  contribution: PluginForgeClientProviderContribution,
): PluginForgeClientProviderContribution {
  const definition = normalizeForgeDefinition(contribution.definition);
  const { id } = definition;
  let facts = contribution.facts;
  if (facts) {
    const family = requireForgeId(facts.family, "Forge facts family");
    if (typeof facts.schema?.safeParse !== "function")
      throw new Error(`Forge provider ${id} has no valid facts schema`);
    if (
      facts.deriveMergeCapability !== undefined &&
      typeof facts.deriveMergeCapability !== "function"
    )
      throw new Error(`Forge provider ${id} has an invalid merge capability callback`);
    facts = { ...facts, family };
  }
  validateForgeGrammar(contribution.urlGrammar, id);
  validateForgeView(contribution.view, id);
  return { ...contribution, definition, ...(facts ? { facts } : {}) };
}

export type PluginClientRuntime = Pick<
  PluginClientContext,
  | "i18n"
  | "playAudio"
  | "paseo"
  | "rpc"
  | "openSettings"
  | "openScreen"
  | "openSurface"
  | "composers"
  | "openPanel"
  | "workspaceLayout"
  | "subscribe"
  | "addComposerPill"
  | "addHeaderButton"
> & {
  hosts: ReturnType<typeof createPluginHosts>;
  sidebarViewStore?: SidebarViewSelectionStore;
  lifetimeSignal?: AbortSignal;
};

// COMPAT(pluginReactNativeEntrypoint): added in v0.13.0, remove after 2027-04-20
// The 0.12 entry exposed the reveal hook as well as UI components.
const pluginReactNativeCompatRuntime = { ...pluginUiRuntime, useRevealedText };

// PushNotificationIOS crashes iOS fatally via Metro's guardedLoadModule ->
// RCTExceptionsManager.reportFatal because RCTPushNotificationManager is not linked
// in Expo builds, bypassing PluginRegistry's try/catch. Omit it and raw `default`
// while preserving all other enumerable react-native exports as lazy descriptors.
export const OMITTED_REACT_NATIVE_EXPORTS = new Set(["PushNotificationIOS", "default"]);

export function createPluginReactNativeRuntime(
  source: Record<string, unknown>,
): Record<string, unknown> {
  const runtime: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (OMITTED_REACT_NATIVE_EXPORTS.has(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor) continue;
    Object.defineProperty(runtime, key, descriptor);
  }
  return runtime;
}

const pluginReactNativeRuntime = createPluginReactNativeRuntime(
  ReactNative as unknown as Record<string, unknown>,
);

export function runPluginClientBundle(
  installation: { serverId: string; pluginId: string },
  bundle: string,
  runtime: PluginClientRuntime,
  onChange: () => void = () => undefined,
): EvaluatedPlugin {
  const id = installation.pluginId;
  const collector: Omit<EvaluatedPlugin, "id" | "cleanup"> = emptyPluginContributions();
  const surfaceIds = new Set<string>();
  const sidebarViewIds = new Set<string>();
  const settingsScreenIds = new Set<string>();
  const sidebarItemIds: Record<PluginSidebarSection, Set<string>> = {
    header: new Set(),
    footer: new Set(),
  };
  const workspaceRowItemIds = new Set<string>();
  const filePanelIds = new Set<string>();
  const composerItemIds = new Set<string>();
  const composerPillItemIds = new Set<string>();
  const newWorkspaceItemIds = new Set<string>();
  const workspacePanelIds = new Set<string>();
  const commandCenterItemIds = new Set<string>();
  const actionIds = new Set<string>();
  const skippedActionIds = new Set<string>();
  const keybindingIds = new Set<string>();
  const clientSlashCommandNames = new Set<string>();
  const attachmentSourceIds = new Set<string>();
  const themeIds = new Set<string>();
  const chatFooterItemIds = new Set<string>();
  const timelineTransformerIds = new Set<string>();
  const timelineRendererIds = new Set<string>();
  const forgeProviderIds = new Set<string>();
  const markdownMatcherIds = new Set<string>();
  const removals = new Set<PluginCleanup>();
  let setupComplete = false;
  let stopped = false;
  function trackCleanup(cleanup: PluginCleanup): PluginCleanup {
    let active = true;
    const remove = () => {
      if (!active) return;
      active = false;
      removals.delete(remove);
      void Promise.resolve(cleanup()).catch((error) => {
        console.warn(`[Plugins] Cleanup failed for ${id}`, error);
      });
    };
    removals.add(remove);
    return remove;
  }
  function trackButton(
    registration: PluginButtonRegistration<PluginText>,
  ): PluginButtonRegistration<PluginText> {
    let active = true;
    const remove = () => {
      if (!active) return;
      active = false;
      registration.remove();
      removals.delete(remove);
    };
    removals.add(remove);
    return {
      update: (patch) => {
        if (active && !stopped) registration.update(patch);
      },
      remove,
    };
  }
  /** An action this plugin has added, by bare id; skipped actions propagate skipping, unknown ids throw. */
  function resolveRegisteredAction(
    value: unknown,
  ): { ok: true; action: string } | { ok: false; skipped: string } {
    const action = typeof value === "string" ? value.trim() : "";
    if (skippedActionIds.has(action)) {
      return { ok: false, skipped: action };
    }
    if (!actionIds.has(action)) {
      throw new Error(`Unknown action "${String(value)}": add it with client.addAction first`);
    }
    return { ok: true, action };
  }
  function keybindingScope(
    bindingId: string,
    when: unknown,
  ): { supported: true; scope: string | undefined } | { supported: false } {
    if (when === undefined) return { supported: true, scope: undefined };
    if (typeof when !== "object" || when === null || Array.isArray(when)) {
      throw new Error(`Keybinding ${bindingId}: when supports only scope`);
    }
    const unknownKeys = Object.keys(when).filter((key) => key !== "scope");
    if (unknownKeys.length > 0) {
      console.warn(
        `[Plugins] Skipping keybinding ${bindingId}: unsupported when predicate keys (${unknownKeys.join(", ")})`,
      );
      return { supported: false };
    }
    const scope = (when as { scope?: unknown }).scope;
    return {
      supported: true,
      scope:
        scope === undefined ? undefined : requireBareId(scope, `keybinding ${bindingId} scope`),
    };
  }
  const shortcutRuntime = createPluginShortcutRuntime({
    pluginId: id,
    hasAction: (actionId) => actionIds.has(actionId),
    isSkippedAction: (actionId) => skippedActionIds.has(actionId),
  });
  const notifyChange = () => {
    if (setupComplete) onChange();
  };
  function register<T>(items: T[], item: T, release?: () => void): PluginCleanup {
    items.push(item);
    notifyChange();
    let active = true;
    const remove = () => {
      if (!active) return;
      active = false;
      const index = items.indexOf(item);
      if (index !== -1) items.splice(index, 1);
      release?.();
      removals.delete(remove);
      notifyChange();
    };
    removals.add(remove);
    return remove;
  }
  function addSidebarItem({
    section,
    contribution,
    presentation,
  }: {
    section: PluginSidebarSection;
    contribution: PluginSidebarItemContribution;
    presentation?: "icon";
  }): PluginCleanup {
    const ids = sidebarItemIds[section];
    const normalizedId = requireId(contribution.id, `sidebar ${section} item id`);
    if (ids.has(normalizedId))
      throw new Error(`Duplicate sidebar ${section} item: ${normalizedId}`);
    const title = normalizePluginText(contribution.title);
    if (!title) throw new Error(`Sidebar item ${normalizedId} has no title`);
    if (!isComponentType(contribution.Component)) {
      throw new Error(`Sidebar item ${normalizedId} is not a component`);
    }
    ids.add(normalizedId);
    return register(
      collector.sidebarItems[section],
      { id: normalizedId, title, Component: contribution.Component, presentation },
      () => ids.delete(normalizedId),
    );
  }
  type EvaluatedPanelRegistrationInput =
    | (Omit<Extract<PluginWorkspacePanelContribution, { context: "workspace" }>, "paramsSchema"> & {
        params?: PluginPanelParamsSchema;
      })
    | (Omit<Extract<PluginWorkspacePanelContribution, { context: "agent" }>, "paramsSchema"> & {
        params?: PluginPanelParamsSchema;
      });
  function registerPanel(contribution: EvaluatedPanelRegistrationInput): PluginCleanup {
    const normalizedId = requireId(contribution.id, "workspace panel id");
    if (workspacePanelIds.has(normalizedId)) {
      throw new Error(`Duplicate workspace panel: ${normalizedId}`);
    }
    const title = normalizePluginText(contribution.title);
    if (!title) throw new Error(`Workspace panel ${normalizedId} has no title`);
    const icon = parsePluginIcon(`Workspace panel ${normalizedId}`, contribution.icon);
    if (typeof contribution.Component !== "function") {
      throw new Error(`Workspace panel ${normalizedId} is not a component`);
    }
    let paramsSchema: PluginPanelParamsSchema | undefined;
    if (contribution.params !== undefined) {
      if (!contribution.params || typeof contribution.params.safeParse !== "function") {
        throw new Error(`Workspace panel ${normalizedId} has invalid params schema`);
      }
      paramsSchema = contribution.params;
    }
    if (contribution.identity !== undefined && typeof contribution.identity !== "function") {
      throw new Error(`Workspace panel ${normalizedId} has invalid identity function`);
    }
    const locations = normalizePanelLocations(normalizedId, contribution.locations);
    if (!locations) return () => {};
    const minWidth = normalizePanelMinWidth(
      `Workspace panel ${normalizedId}`,
      contribution.minWidth,
    );
    workspacePanelIds.add(normalizedId);
    const evaluated: EvaluatedPlugin["workspacePanels"][number] =
      contribution.context === "agent"
        ? {
            id: normalizedId,
            title,
            icon,
            context: "agent",
            locations,
            ...(minWidth !== undefined ? { minWidth } : {}),
            ...(paramsSchema ? { paramsSchema } : {}),
            ...(contribution.identity ? { identity: contribution.identity } : {}),
            Component: contribution.Component,
          }
        : {
            id: normalizedId,
            title,
            icon,
            context: "workspace",
            locations,
            ...(minWidth !== undefined ? { minWidth } : {}),
            ...(paramsSchema ? { paramsSchema } : {}),
            ...(contribution.identity ? { identity: contribution.identity } : {}),
            Component: contribution.Component,
          };
    return register(collector.workspacePanels, evaluated, () =>
      workspacePanelIds.delete(normalizedId),
    );
  }
  const sidebarView = createPluginSidebarViewController({
    pluginId: id,
    isOwnedViewId: (viewId) => sidebarViewIds.has(viewId),
    isStopped: () => stopped,
    signal: runtime.lifetimeSignal,
    store: runtime.sidebarViewStore ?? defaultSidebarViewSelectionStore,
    trackCleanup,
  });

  function legacyShortcutCombo(value: unknown): string | undefined {
    if (typeof value !== "string" || !value.trim()) return undefined;
    const combo = value.trim();
    try {
      parseChordString(combo);
      return combo;
    } catch {
      return undefined;
    }
  }

  const legacyShortcutAction = (
    item: Extract<PluginCommandCenterItemContribution, { context: string }>,
    actionId: string,
    title: PluginText,
    icon: ReturnType<typeof parsePluginIcon>,
  ) =>
    ({
      id: actionId,
      title,
      icon,
      context: item.context,
      run: item.onSelect,
    }) as PluginActionContribution<PluginText>;

  const pluginContext: PluginClientContext = {
    ...runtime,
    sidebarView,
    addSettingsScreen(contribution) {
      const screenId = requireId(contribution.id, "settings screen id");
      if (settingsScreenIds.has(screenId))
        throw new Error(`Duplicate settings screen: ${screenId}`);
      if (!normalizePluginText(contribution.title))
        throw new Error(`Invalid settings screen: ${screenId}`);
      const icon = parsePluginIcon(`Settings screen ${screenId}`, contribution.icon);
      settingsScreenIds.add(screenId);
      return register(collector.settingsScreens, { ...contribution, id: screenId, icon }, () =>
        settingsScreenIds.delete(screenId),
      );
    },
    addScreen(contribution: PluginScreenContribution) {
      if (typeof contribution !== "object" || contribution === null) {
        throw new Error("addScreen takes { id, title, Component }");
      }
      const normalizedId = requireId(contribution.id, "screen id");
      if (surfaceIds.has(normalizedId)) throw new Error(`Duplicate screen: ${normalizedId}`);
      const title = requireScreenTitle(normalizedId, contribution.title);
      if (!isComponentType(contribution.Component)) {
        throw new Error(`Screen ${normalizedId} is not a component`);
      }
      surfaceIds.add(normalizedId);
      return register(
        collector.surfaces,
        { id: normalizedId, title, Component: contribution.Component },
        () => surfaceIds.delete(normalizedId),
      );
    },
    addComposerItem(contribution) {
      const normalizedId = requireId(contribution.id, "composer item id");
      if (composerItemIds.has(normalizedId))
        throw new Error(`Duplicate composer item: ${normalizedId}`);
      if (!isComponentType(contribution.Component)) {
        throw new Error(`Composer item ${normalizedId} is not a component`);
      }
      composerItemIds.add(normalizedId);
      return register(
        collector.composerItems,
        { id: normalizedId, Component: contribution.Component },
        () => composerItemIds.delete(normalizedId),
      );
    },
    addComposerPillItem(contribution: PluginComposerPillItemContribution) {
      const itemId = requireId(contribution.id, "composer pill item id");
      if (composerPillItemIds.has(itemId))
        throw new Error(`Duplicate composer pill item: ${itemId}`);
      const title = normalizePluginText(contribution.title);
      if (!title) throw new Error(`Composer pill item ${itemId} has no title`);
      if (!isComponentType(contribution.Component)) {
        throw new Error(`Composer pill item ${itemId} is not a component`);
      }
      composerPillItemIds.add(itemId);
      return register(
        collector.composerPillItems,
        { id: itemId, title, Component: contribution.Component },
        () => composerPillItemIds.delete(itemId),
      );
    },
    addNewWorkspaceItem(contribution) {
      const normalizedId = requireId(contribution.id, "New workspace item id");
      if (newWorkspaceItemIds.has(normalizedId))
        throw new Error(`Duplicate New workspace item: ${normalizedId}`);
      if (!isComponentType(contribution.Component)) {
        throw new Error(`New workspace item ${normalizedId} is not a component`);
      }
      newWorkspaceItemIds.add(normalizedId);
      return register(
        collector.newWorkspaceItems,
        { id: normalizedId, Component: contribution.Component },
        () => newWorkspaceItemIds.delete(normalizedId),
      );
    },
    addSidebarView(contribution) {
      const normalizedId = requireId(contribution.id, "sidebar view id");
      if (sidebarViewIds.has(normalizedId))
        throw new Error(`Duplicate sidebar view: ${normalizedId}`);
      if (!isComponentType(contribution.Component))
        throw new Error(`Sidebar view ${normalizedId} is not a component`);
      const title = requirePluginText(contribution.title);
      sidebarViewIds.add(normalizedId);
      return register(collector.sidebarViews, { ...contribution, id: normalizedId, title }, () =>
        sidebarViewIds.delete(normalizedId),
      );
    },
    addSidebarHeaderItem(contribution: PluginSidebarItemContribution) {
      return addSidebarItem({ section: "header", contribution });
    },
    addSidebarFooterIcon(contribution: PluginSidebarItemContribution) {
      return addSidebarItem({ section: "footer", contribution, presentation: "icon" });
    },
    addSidebarFooterItem(contribution: PluginSidebarItemContribution) {
      return addSidebarItem({ section: "footer", contribution });
    },
    addWorkspaceRowBadgeItem(contribution: PluginWorkspaceRowBadgeItemContribution) {
      const itemId = requireId(contribution.id, "workspace row badge item id");
      if (workspaceRowItemIds.has(itemId))
        throw new Error(`Duplicate workspace row badge item: ${itemId}`);
      const title = normalizePluginText(contribution.title);
      if (!title) throw new Error(`Workspace row badge item ${itemId} has no title`);
      const icon = parsePluginIcon(`Workspace row badge item ${itemId}`, contribution.icon);
      if (!isComponentType(contribution.Component)) {
        throw new Error(`Workspace row badge item ${itemId} is not a component`);
      }
      workspaceRowItemIds.add(itemId);
      return register(
        collector.workspaceRowBadgeItems,
        { id: itemId, title, icon, Component: contribution.Component },
        () => workspaceRowItemIds.delete(itemId),
      );
    },
    // COMPAT(pluginSidebarAliases): added in v0.11.0, remove after 2027-03-29
    // Titled by its id; a legacy item pointing at it lends the header its own title instead.
    addSurface(surfaceId: string, Component: ComponentType<PluginSurfaceProps>) {
      if (!isComponentType(Component)) throw new Error(`Screen ${surfaceId} is not a component`);
      return pluginContext.addScreen({
        id: surfaceId,
        title: surfaceId,
        Component: (props: PluginScreenProps) => React.createElement(Component, props),
      });
    },
    // COMPAT(pluginSidebarAliases): added in v0.11.0, remove after 2027-03-29
    addSidebarItem(contribution: PluginSidebarContribution) {
      const normalizedId = requireId(contribution.id, "sidebar item id");
      const legacy = {
        id: normalizedId,
        title: normalizePluginText(contribution.title),
        icon: parsePluginIcon(`Sidebar item ${normalizedId}`, contribution.icon),
        surface: requireId(contribution.surface, "sidebar surface id"),
        badge: normalizeSidebarBadge(contribution.badge),
      };
      // Shares the header's ids: the sidebar orders both kinds of item under one key.
      const ids = sidebarItemIds.header;
      if (ids.has(normalizedId)) throw new Error(`Duplicate sidebar header item: ${normalizedId}`);
      if (!legacy.title) throw new Error(`Sidebar item ${normalizedId} has no title`);
      ids.add(normalizedId);
      return register(collector.legacySidebarItems, legacy, () => ids.delete(normalizedId));
    },
    setSidebarBadge(itemId: string, badge: number | null) {
      if (stopped) return;
      const item = collector.legacySidebarItems.find((candidate) => candidate.id === itemId.trim());
      if (!item) throw new Error(`Sidebar item is unavailable: ${itemId}`);
      const next = normalizeSidebarBadge(badge);
      if (item.badge === next) return;
      // Mutated in place: `register` removes contributions by identity, so the array entry has to
      // stay the same object. The registry republishes a fresh snapshot, which is what re-renders.
      item.badge = next;
      notifyChange();
    },
    addFilePanel(contribution) {
      const panelId = requireId(contribution.id, "file panel id");
      if (filePanelIds.has(panelId)) throw new Error(`Duplicate file panel: ${panelId}`);
      const title = normalizePluginText(contribution.title);
      if (!title) throw new Error(`File panel ${panelId} has no title`);
      const icon = parsePluginIcon(`File panel ${panelId}`, contribution.icon);
      const files = contribution.files;
      const validEntries = (entries: unknown, extension: boolean): entries is string[] =>
        Array.isArray(entries) &&
        entries.every(
          (entry) =>
            typeof entry === "string" &&
            entry.trim() === entry &&
            entry.length > 0 &&
            !/[\\/*?]/.test(entry) &&
            (!extension || !entry.includes(".")),
        );
      if (!files || typeof files !== "object" || Array.isArray(files)) {
        throw new Error(`File panel ${panelId} has invalid selector`);
      }
      const unknownKeys = Object.keys(files).filter(
        (key) => key !== "extensions" && key !== "filenames",
      );
      if (unknownKeys.length > 0) {
        console.warn(
          `[Plugins] File panel ${panelId} ignored unknown matcher keys: ${unknownKeys.join(", ")}`,
        );
      }
      const rawExtensions = (files as { extensions?: unknown }).extensions;
      const rawFilenames = (files as { filenames?: unknown }).filenames;
      let extensions: string[];
      if (rawExtensions === undefined) {
        if (unknownKeys.length === 0) {
          throw new Error(`File panel ${panelId} has invalid selector`);
        }
        extensions = [];
      } else if (!validEntries(rawExtensions, true)) {
        throw new Error(`File panel ${panelId} has invalid selector`);
      } else {
        extensions = [...rawExtensions];
      }
      if (rawFilenames !== undefined && !validEntries(rawFilenames, false)) {
        throw new Error(`File panel ${panelId} has invalid selector`);
      }
      const filenames = rawFilenames !== undefined ? [...rawFilenames] : undefined;
      if (extensions.length === 0 && !filenames?.length) {
        if (unknownKeys.length > 0) {
          console.warn(`[Plugins] Skipping file panel ${panelId}: no supported file matchers`);
          return () => {};
        }
        throw new Error(`File panel ${panelId} has invalid selector`);
      }
      if (typeof contribution.Component !== "function")
        throw new Error(`File panel ${panelId} is not a component`);
      const minWidth = normalizePanelMinWidth(`File panel ${panelId}`, contribution.minWidth);
      filePanelIds.add(panelId);
      return register(
        collector.filePanels,
        {
          ...contribution,
          id: panelId,
          title,
          icon,
          ...(minWidth !== undefined ? { minWidth } : {}),
          files: {
            extensions,
            ...(filenames ? { filenames } : {}),
          },
        },
        () => filePanelIds.delete(panelId),
      );
    },
    addAgentPanel(
      contribution:
        | PluginAgentPanelContribution<PluginText, PluginPanelParamsSchema>
        | PluginAgentPanelContribution<PluginText>,
    ) {
      return registerPanel({
        ...contribution,
        context: "agent",
      } as Parameters<typeof registerPanel>[0]);
    },
    addWorkspacePanel(
      input:
        | WorkspacePanelInput<PluginText, PluginPanelParamsSchema>
        | WorkspacePanelInput<PluginText>,
    ) {
      // COMPAT(pluginAgentPanelAlias): added in v0.13.0, remove after 2027-04-23
      if (input.context === "agent") return pluginContext.addAgentPanel(input);
      // COMPAT(pluginPanelFlatProps): added in v0.13.0, remove after 2027-04-23
      if (input.context !== undefined && input.context !== "workspace") {
        if (typeof input.context === "string") {
          console.warn(
            `[Plugins] Skipping workspace panel ${String(input.id)}: unsupported context "${input.context}"`,
          );
          return () => {};
        }
        throw new Error(`Workspace panel ${input.id} has invalid context`);
      }
      return registerPanel({
        ...input,
        context: "workspace",
      } as Parameters<typeof registerPanel>[0]);
    },
    addAction(contribution: PluginActionContribution<PluginText>) {
      const actionId = requireBareId(contribution.id, "action id");
      if (actionIds.has(actionId) || skippedActionIds.has(actionId)) {
        throw new Error(`Duplicate action: ${actionId}`);
      }
      const title = normalizePluginText(contribution.title);
      if (!title) throw new Error(`Action ${actionId} has no title`);
      if (
        contribution.context !== "global" &&
        contribution.context !== "workspace" &&
        contribution.context !== "agent"
      ) {
        const rawContext: unknown = Reflect.get(contribution, "context");
        if (typeof rawContext === "string") {
          console.warn(
            `[Plugins] Skipping action ${actionId}: unsupported context "${rawContext}"`,
          );
          skippedActionIds.add(actionId);
          let active = true;
          const remove = () => {
            if (!active) return;
            active = false;
            skippedActionIds.delete(actionId);
            removals.delete(remove);
          };
          removals.add(remove);
          return remove;
        }
        throw new Error(`Action ${actionId} has invalid context`);
      }
      if (contribution.run !== undefined && typeof contribution.run !== "function") {
        throw new Error(`Action ${actionId} run must be a function`);
      }
      const icon =
        contribution.icon === undefined
          ? undefined
          : parsePluginIcon(`Action ${actionId}`, contribution.icon);
      actionIds.add(actionId);
      return register(
        collector.actions,
        { ...contribution, id: actionId, title, ...(icon !== undefined ? { icon } : {}) },
        () => actionIds.delete(actionId),
      );
    },
    addKeybinding(contribution: PluginKeybindingContribution) {
      const resolvedAction = resolveRegisteredAction(contribution.action);
      if (!resolvedAction.ok) {
        console.warn(
          `[Plugins] Skipping keybinding for skipped action "${resolvedAction.skipped}"`,
        );
        return () => {};
      }
      const action = resolvedAction.action;
      const bindingId =
        contribution.id === undefined ? action : requireBareId(contribution.id, "keybinding id");
      if (keybindingIds.has(bindingId)) {
        throw new Error(
          contribution.id === undefined
            ? `Keybinding for ${action} needs its own id: the action's first keybinding already uses "${action}"`
            : `Duplicate keybinding: ${bindingId}`,
        );
      }
      const combo = typeof contribution.combo === "string" ? contribution.combo.trim() : "";
      try {
        parseChordString(combo);
      } catch {
        throw new Error(`Invalid combo for keybinding ${bindingId}: ${String(contribution.combo)}`);
      }
      const when = keybindingScope(bindingId, contribution.when);
      if (!when.supported) return () => {};
      keybindingIds.add(bindingId);
      return register(
        collector.keybindings,
        {
          id: bindingId,
          action,
          combo,
          ...(when.scope !== undefined ? { scope: when.scope } : {}),
        },
        () => keybindingIds.delete(bindingId),
      );
    },
    addCommandCenterItem(contribution: PluginCommandCenterItemContribution) {
      const normalizedId = requireId(contribution.id, "Command Center item id");
      if (commandCenterItemIds.has(normalizedId)) {
        throw new Error(`Duplicate Command Center item: ${normalizedId}`);
      }
      if ("action" in contribution) {
        if (["onSelect", "title", "icon", "context"].some((field) => field in contribution)) {
          throw new Error(
            `Command Center item ${normalizedId} runs an action, so it takes its title, icon and context from the action and has no onSelect`,
          );
        }
        const resolvedAction = resolveRegisteredAction(contribution.action);
        if (!resolvedAction.ok) {
          console.warn(
            `[Plugins] Skipping Command Center item ${normalizedId} for skipped action "${resolvedAction.skipped}"`,
          );
          return () => {};
        }
        const action = resolvedAction.action;
        commandCenterItemIds.add(normalizedId);
        return register(
          collector.commandCenterItems,
          {
            id: normalizedId,
            action,
            keywords: contribution.keywords?.map((keyword) => keyword.trim()).filter(Boolean),
          },
          () => commandCenterItemIds.delete(normalizedId),
        );
      }
      const title = normalizePluginText(contribution.title);
      if (!title) throw new Error(`Command Center item ${normalizedId} has no title`);
      const icon = parsePluginIcon(`Command Center item ${normalizedId}`, contribution.icon);
      if (
        contribution.context !== "global" &&
        contribution.context !== "workspace" &&
        contribution.context !== "agent"
      ) {
        const rawContext: unknown = Reflect.get(contribution, "context");
        if (typeof rawContext === "string") {
          console.warn(
            `[Plugins] Skipping Command Center item ${normalizedId}: unsupported context "${rawContext}"`,
          );
          return () => {};
        }
        throw new Error(`Command Center item ${normalizedId} has invalid context`);
      }
      if (typeof contribution.onSelect !== "function") {
        throw new Error(`Command Center item ${normalizedId} has no callback`);
      }
      const combo = legacyShortcutCombo(contribution.shortcut);
      if (combo) {
        // An underscore excludes this internal id from the plugin's bare action namespace.
        const encodedId = Array.from(normalizedId, (char) => char.codePointAt(0)!.toString(16));
        const actionId = `legacy_command.${encodedId.join("-")}`;
        const removeAction = register(
          collector.actions,
          legacyShortcutAction(contribution, actionId, title, icon),
          () => undefined,
        );
        const removeBinding = register(
          collector.keybindings,
          { id: actionId, action: actionId, combo, legacyCommandId: normalizedId },
          () => undefined,
        );
        commandCenterItemIds.add(normalizedId);
        return register(
          collector.commandCenterItems,
          {
            id: normalizedId,
            action: actionId,
            keywords: contribution.keywords?.map((keyword) => keyword.trim()).filter(Boolean),
          },
          () => {
            commandCenterItemIds.delete(normalizedId);
            removeBinding();
            removeAction();
          },
        );
      }
      commandCenterItemIds.add(normalizedId);
      return register(
        collector.commandCenterItems,
        {
          ...contribution,
          id: normalizedId,
          title,
          icon,
          keywords: contribution.keywords?.map((keyword) => keyword.trim()).filter(Boolean),
        },
        () => commandCenterItemIds.delete(normalizedId),
      );
    },
    addSlashCommand(contribution: PluginClientSlashCommandContribution) {
      const name = requireId(contribution.name, "client slash command name");
      if (clientSlashCommandNames.has(name)) {
        throw new Error(`Duplicate client slash command: ${name}`);
      }
      const description = normalizePluginText(contribution.description);
      if (!description) throw new Error(`Client slash command ${name} has no description`);
      if (contribution.context !== "workspace" && contribution.context !== "agent") {
        const rawContext: unknown = Reflect.get(contribution, "context");
        if (typeof rawContext === "string") {
          console.warn(
            `[Plugins] Skipping client slash command ${name}: unsupported context "${rawContext}"`,
          );
          return () => {};
        }
        throw new Error(`Client slash command ${name} has invalid context`);
      }
      if (typeof contribution.onSubmit !== "function") {
        throw new Error(`Client slash command ${name} has no callback`);
      }
      clientSlashCommandNames.add(name);
      return register(
        collector.clientSlashCommands,
        {
          ...contribution,
          name,
          description,
          argumentHint: normalizePluginText(contribution.argumentHint),
        },
        () => clientSlashCommandNames.delete(name),
      );
    },
    addAttachmentSource(contribution: PluginAttachmentSourceContribution) {
      const normalizedId = requireId(contribution.id, "attachment source id");
      if (attachmentSourceIds.has(normalizedId)) {
        throw new Error(`Duplicate attachment source: ${normalizedId}`);
      }
      const title = normalizePluginText(contribution.title);
      const pickerTitle = normalizePluginText(contribution.pickerTitle);
      const searchPlaceholder = normalizePluginText(contribution.searchPlaceholder);
      const method = contribution.search.name.trim();
      if (!title) throw new Error(`Attachment source ${normalizedId} has no title`);
      const icon = parseSerializablePluginIcon(
        `Attachment source ${normalizedId}`,
        contribution.icon,
      );
      if (!pickerTitle) throw new Error(`Attachment source ${normalizedId} has no picker title`);
      if (!searchPlaceholder) {
        throw new Error(`Attachment source ${normalizedId} has no search placeholder`);
      }
      if (!method) throw new Error(`Attachment source ${normalizedId} has no search RPC`);
      attachmentSourceIds.add(normalizedId);
      return register(
        collector.attachmentSources,
        {
          id: normalizedId,
          title,
          icon,
          pickerTitle,
          searchPlaceholder,
          search: { ...contribution.search, name: method },
        },
        () => attachmentSourceIds.delete(normalizedId),
      );
    },
    addMarkdownMatcher(contribution) {
      if (typeof contribution !== "object" || contribution === null) {
        throw new Error("addMarkdownMatcher takes { id, pattern, onPress }");
      }
      const normalizedId = requireId(contribution.id, "Markdown matcher id");
      if (markdownMatcherIds.has(normalizedId)) {
        throw new Error(`Duplicate Markdown matcher: ${normalizedId}`);
      }
      const matcher = parsePluginMarkdownMatcher(normalizedId, contribution);
      markdownMatcherIds.add(normalizedId);
      return register(collector.markdownMatchers, matcher, () =>
        markdownMatcherIds.delete(normalizedId),
      );
    },
    addTheme(contribution: PluginThemeContribution) {
      const normalizedId = requireId(contribution.id, "theme id");
      if (themeIds.has(normalizedId)) throw new Error(`Duplicate theme: ${normalizedId}`);
      let theme: PluginThemeContribution;
      try {
        theme = parsePluginThemeContribution({ ...contribution, id: normalizedId });
      } catch (error) {
        console.warn(`[Plugins] Skipping unsupported theme ${normalizedId}`, error);
        return () => {};
      }
      themeIds.add(normalizedId);
      return register(collector.themes, theme, () => themeIds.delete(normalizedId));
    },
    addChatFooterItem(contribution) {
      const normalizedId = requireId(contribution.id, "chat footer item id");
      if (chatFooterItemIds.has(normalizedId))
        throw new Error(`Duplicate chat footer item: ${normalizedId}`);
      if (!isComponentType(contribution.Component))
        throw new Error(`Chat footer item ${normalizedId} is not a component`);
      chatFooterItemIds.add(normalizedId);
      return register(
        collector.chatFooterItems,
        { id: normalizedId, Component: contribution.Component },
        () => chatFooterItemIds.delete(normalizedId),
      );
    },
    addCodeBlockRenderer(contribution) {
      const normalizedId = requireId(contribution.id, "code block renderer id");
      if (collector.codeBlockRenderers.some((renderer) => renderer.id === normalizedId))
        throw new Error(`Duplicate code block renderer: ${normalizedId}`);
      const languages = requireFenceLanguages(normalizedId, contribution.languages);
      if (typeof contribution.render !== "function")
        throw new Error(`Code block renderer ${normalizedId} has no render function`);
      return register(collector.codeBlockRenderers, {
        id: normalizedId,
        languages,
        render: contribution.render,
      });
    },
    addTimelineTransformer(contribution: PluginTimelineTransformerContribution) {
      const normalizedId = requireId(contribution.id, "timeline transformer id");
      if (timelineTransformerIds.has(normalizedId)) {
        throw new Error(`Duplicate timeline transformer: ${normalizedId}`);
      }
      if (!contribution.query || typeof contribution.query.itemType !== "string") {
        throw new Error(`Timeline transformer ${normalizedId} has no item type`);
      }
      if (!TIMELINE_ITEM_TYPES.has(contribution.query.itemType)) {
        console.warn(
          `[Plugins] Skipping timeline transformer ${normalizedId}: unsupported item type "${contribution.query.itemType}"`,
        );
        return () => {};
      }
      if (typeof contribution.transform !== "function") {
        throw new Error(`Timeline transformer ${normalizedId} has no transform`);
      }
      if (contribution.id !== normalizedId) {
        throw new Error(`Invalid timeline transformer id: ${contribution.id}`);
      }
      timelineTransformerIds.add(normalizedId);
      return register(collector.timelineTransformers, contribution, () =>
        timelineTransformerIds.delete(normalizedId),
      );
    },
    addTimelineRenderer(contribution: PluginTimelineRendererContribution) {
      const kind = requireId(contribution.kind, "timeline renderer kind");
      if (!Number.isInteger(contribution.version) || contribution.version < 1) {
        throw new Error(`Timeline renderer ${kind} has invalid version`);
      }
      const rendererId = `${kind}/${contribution.version}`;
      if (timelineRendererIds.has(rendererId)) {
        throw new Error(`Duplicate timeline renderer: ${rendererId}`);
      }
      if (!contribution.schema || typeof contribution.schema.safeParse !== "function") {
        throw new Error(`Timeline renderer ${rendererId} has no schema`);
      }
      if (typeof contribution.Component !== "function") {
        throw new Error(`Timeline renderer ${rendererId} is not a component`);
      }
      timelineRendererIds.add(rendererId);
      return register(collector.timelineRenderers, { ...contribution, kind }, () =>
        timelineRendererIds.delete(rendererId),
      );
    },
    onNotificationOpen(handler: PluginNotificationOpenHandler) {
      if (typeof handler !== "function") {
        throw new Error("onNotificationOpen takes a callback function");
      }
      return register(collector.notificationOpenHandlers, handler, () => {});
    },
    addForgeClientProvider(contribution: PluginForgeClientProviderContribution) {
      const normalized = normalizeForgeClientProvider(contribution);
      const providerId = normalized.definition.id;
      if (forgeProviderIds.has(providerId)) {
        throw new Error(`Duplicate Forge provider: ${providerId}`);
      }
      forgeProviderIds.add(providerId);
      return register(collector.forgeClientProviders!, normalized, () =>
        forgeProviderIds.delete(providerId),
      );
    },
    addComposerPill(contribution) {
      if (stopped) throw new Error("Plugin has stopped");
      return trackButton(runtime.addComposerPill(contribution));
    },
    addHeaderButton(contribution) {
      if (stopped) throw new Error("Plugin has stopped");
      return trackButton(runtime.addHeaderButton(contribution));
    },
  };
  const uiRuntime = { ...pluginUiRuntime, Shortcut: shortcutRuntime.Shortcut };
  const runtimeRequire = (name: string): unknown => {
    // COMPAT(pluginReactNativeEntrypoint): added in v0.13.0, remove after 2027-04-20
    if (name === "@getpaseo/plugin/client/react-native") return pluginReactNativeCompatRuntime;
    if (name === "@getpaseo/plugin/client/ui") return uiRuntime;
    if (name === "react") return React;
    if (name === "react/jsx-runtime") return ReactJsxRuntime;
    if (name === "react-native") return pluginReactNativeRuntime;
    if (name === "@getpaseo/plugin") return pluginSharedRuntime;
    if (name === "@getpaseo/plugin/client")
      return {
        ...pluginClientRuntime,
        useSettings: (definition: import("@getpaseo/plugin").SettingsDefinition) =>
          useSettings(definition, id),
        useActionScope: shortcutRuntime.useActionScope,
        useActionHandler: shortcutRuntime.useActionHandler,
        openExternalUrl,
        getPaseoClient: (serverId: string) => runtime.hosts.getPaseoClient(serverId),
        useHosts: () =>
          React.useSyncExternalStore(
            runtime.hosts.subscribe,
            runtime.hosts.getSnapshot,
            runtime.hosts.getSnapshot,
          ),
      };
    if (name === "@tanstack/react-query") return ReactQuery;
    if (name === "zod") return Zod;
    throw new Error(`Module "${name}" is not available in plugin client code`);
  };
  const factory = evaluatePluginSource(bundle, installation);
  if (typeof factory !== "function")
    throw new Error(`Plugin ${id} client bundle is not executable`);
  const exports = factory(runtimeRequire);
  const setup =
    exports !== null && typeof exports === "object" ? Reflect.get(exports, "default") : undefined;
  if (typeof setup !== "function") {
    throw new Error(`Plugin ${id} must default export a function`);
  }
  let entryCleanup: PluginCleanup | undefined;
  try {
    entryCleanup = setup(pluginContext);
    if (typeof entryCleanup !== "function")
      throw new Error(`Plugin ${id} contribution must return a cleanup function`);
    for (const item of collector.legacySidebarItems) {
      if (!surfaceIds.has(item.surface)) {
        throw new Error(`Sidebar item ${item.id} references missing surface ${item.surface}`);
      }
    }
  } catch (error) {
    stopped = true;
    try {
      void Promise.resolve(
        typeof entryCleanup === "function" ? entryCleanup() : entryCleanup,
      ).catch((cleanupError) => {
        console.warn(`[Plugins] Cleanup failed after setup error for ${id}`, cleanupError);
      });
    } catch (cleanupError) {
      console.warn(`[Plugins] Cleanup failed after setup error for ${id}`, cleanupError);
    } finally {
      for (const remove of removals) remove();
    }
    throw error;
  }
  setupComplete = true;
  const cleanupEntry = entryCleanup;
  const cleanup = async () => {
    if (stopped) return;
    stopped = true;
    try {
      await cleanupEntry();
    } finally {
      for (const remove of removals) remove();
    }
  };
  return {
    id,
    cleanup,
    surfaces: collector.surfaces,
    settingsScreens: collector.settingsScreens,
    sidebarViews: collector.sidebarViews,
    sidebarItems: collector.sidebarItems,
    legacySidebarItems: collector.legacySidebarItems,
    workspaceRowBadgeItems: collector.workspaceRowBadgeItems,
    filePanels: collector.filePanels,
    composerItems: collector.composerItems,
    composerPillItems: collector.composerPillItems,
    newWorkspaceItems: collector.newWorkspaceItems,
    workspacePanels: collector.workspacePanels as EvaluatedPlugin["workspacePanels"],
    actions: collector.actions,
    keybindings: collector.keybindings,
    commandCenterItems: collector.commandCenterItems,
    clientSlashCommands: collector.clientSlashCommands,
    attachmentSources: collector.attachmentSources,
    themes: collector.themes,
    chatFooterItems: collector.chatFooterItems,
    codeBlockRenderers: collector.codeBlockRenderers,
    markdownMatchers: collector.markdownMatchers,
    timelineTransformers: collector.timelineTransformers,
    timelineRenderers: collector.timelineRenderers,
    notificationOpenHandlers: collector.notificationOpenHandlers,
    forgeClientProviders: collector.forgeClientProviders,
  };
}
