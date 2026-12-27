import type {
  PluginText,
  PluginButtonBehavior,
  PluginButton,
  PluginButtonContext,
  PluginButtonRegistration,
  PluginHeaderButtonContribution,
  PluginComposerPillContribution,
} from "@getpaseo/plugin/client";
import type { InstalledPlugin } from "../types";
import {
  requireButtonId,
  validateButton,
  type ButtonValidation,
  type ResolvedPluginButton,
} from "./validation";

export type ButtonPlacement = "header" | "composer";

export interface RegisteredPluginButton {
  key: number;
  id: string;
  installation: InstalledPlugin;
  placement: ButtonPlacement;
  context: PluginButtonContext;
  button: ResolvedPluginButton;
  pending: boolean;
  /**
   * The rendered control whose surface is open. One entry can render in more than one place (a
   * retained workspace keeps its composer mounted while hidden), and only the pressed one opens.
   */
  openIn: string | null;
}

function resolveAction(
  behavior: PluginButtonBehavior<PluginText>,
  path: readonly string[],
): (() => void | Promise<void>) | null {
  if (path.length === 0) return behavior.kind === "action" ? behavior.onPress : null;
  if (behavior.kind !== "menu") return null;
  const item = behavior.items.find((entry) => entry.id === path[0]);
  if (!item || item.kind !== "item" || item.visible === false || item.disabled) return null;
  return resolveAction(item.behavior, path.slice(1));
}

export class PluginButtonStore {
  private entries: readonly RegisteredPluginButton[] = [];
  private nextKey = 0;
  private listeners = new Set<() => void>();

  constructor(private validation: ButtonValidation) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): readonly RegisteredPluginButton[] => this.entries;

  addHeaderButton(
    installation: InstalledPlugin,
    input: PluginHeaderButtonContribution<PluginText>,
  ): PluginButtonRegistration<PluginText> {
    return this.add(installation, input, "header", {
      context: "workspace",
      workspaceId: input.workspaceId.trim(),
    });
  }

  addComposerPill(
    installation: InstalledPlugin,
    input: PluginComposerPillContribution<PluginText>,
  ): PluginButtonRegistration<PluginText> {
    if (!input.agentId.trim()) throw new Error("Plugin composer pill needs an agent");
    return this.add(installation, input, "composer", {
      context: "agent",
      workspaceId: input.workspaceId.trim(),
      agentId: input.agentId.trim(),
    });
  }

  private add(
    installation: InstalledPlugin,
    input: PluginHeaderButtonContribution<PluginText>,
    placement: ButtonPlacement,
    context: PluginButtonContext,
  ): PluginButtonRegistration<PluginText> {
    const id = requireButtonId(input.id);
    if (!context.workspaceId.trim()) throw new Error("Plugin button needs a workspace");
    const duplicate = this.entries.some(
      (entry) =>
        entry.installation === installation &&
        entry.placement === placement &&
        entry.id === id &&
        entry.context.workspaceId === context.workspaceId &&
        (entry.context.context === "workspace" ||
          (context.context === "agent" && entry.context.agentId === context.agentId)),
    );
    if (duplicate) throw new Error(`Duplicate plugin button: ${id}`);
    const key = this.nextKey++;
    let sourceButton: PluginButton<PluginText> = input.button;
    const initialButton = validateButton(sourceButton, this.validation, installation.i18n.resolve);
    if (!initialButton) {
      return { update() {}, remove() {} };
    }
    this.publish([
      ...this.entries,
      {
        key,
        id,
        installation,
        placement,
        context,
        button: initialButton,
        pending: false,
        openIn: null,
      },
    ]);
    const unsubscribe = installation.i18n.subscribe(() => {
      const button = validateButton(sourceButton, this.validation, installation.i18n.resolve);
      if (button) {
        this.replace(key, { button });
      }
    });
    return {
      update: (patch) => {
        const entry = this.entries.find((candidate) => candidate.key === key);
        if (!entry) return;
        const nextSource = { ...sourceButton, ...patch };
        const button = validateButton(nextSource, this.validation, installation.i18n.resolve);
        if (!button) return;
        sourceButton = nextSource;
        const keepsOpenPopover =
          entry.button.behavior.kind === "popover" &&
          button.behavior.kind === "popover" &&
          entry.button.behavior.Content === button.behavior.Content;
        const close =
          !button.visible || button.disabled || (patch.behavior !== undefined && !keepsOpenPopover);
        this.replace(key, { button, openIn: close ? null : entry.openIn });
      },
      remove: () => {
        unsubscribe();
        const next = this.entries.filter((entry) => entry.key !== key);
        if (next.length !== this.entries.length) this.publish(next);
      },
    };
  }

  /** Opens or closes the surface of one rendered control, identified by `control`. */
  setOpen(key: number, control: string, open: boolean): void {
    const entry = this.entries.find((candidate) => candidate.key === key);
    if (!entry) return;
    if (open) {
      if (!entry.button.visible || entry.button.disabled || entry.pending) return;
      this.replace(key, { openIn: control });
      return;
    }
    // Another copy closing (or unmounting) must not close the surface the user opened.
    if (entry.openIn === control) this.replace(key, { openIn: null });
  }

  async run(key: number, path: readonly string[] = []): Promise<void> {
    const entry = this.entries.find((candidate) => candidate.key === key);
    if (!entry || !entry.button.visible || entry.button.disabled || entry.pending) return;
    const action = resolveAction(entry.button.behavior, path);
    if (!action) return;
    this.replace(key, { pending: true });
    try {
      await action();
    } finally {
      this.replace(key, { pending: false });
    }
  }

  private replace(
    key: number,
    patch: Partial<Pick<RegisteredPluginButton, "button" | "openIn" | "pending">>,
  ): void {
    if (!this.entries.some((entry) => entry.key === key)) return;
    this.publish(this.entries.map((entry) => (entry.key === key ? { ...entry, ...patch } : entry)));
  }

  private publish(entries: readonly RegisteredPluginButton[]): void {
    this.entries = entries;
    for (const listener of this.listeners) listener();
  }
}

export function buttonMatches(
  entry: RegisteredPluginButton,
  serverId: string,
  workspaceId: string,
  agentId: string | null,
): boolean {
  if (
    entry.installation.serverId !== serverId ||
    entry.context.workspaceId !== workspaceId ||
    !entry.button.visible
  )
    return false;
  if (agentId === null) return entry.placement === "header";
  return (
    entry.placement === "composer" &&
    entry.context.context === "agent" &&
    entry.context.agentId === agentId
  );
}

/** The host plugin supplies its own permissions, switch actions and nested fallback choices. */
export function isAccountSwitcher(entry: RegisteredPluginButton): boolean {
  return (
    entry.placement === "composer" &&
    entry.id === "account" &&
    (entry.installation.id === "zerosub" || entry.installation.id === "trail") &&
    entry.button.behavior.kind === "menu"
  );
}
