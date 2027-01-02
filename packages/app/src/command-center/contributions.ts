import type { ComponentType } from "react";
import type { ShortcutKey } from "@/utils/format-shortcut";

export interface CommandCenterIconProps {
  size: number;
}

export type CommandCenterIcon = ComponentType<CommandCenterIconProps>;

/**
 * A scoped drill-down list opened inside Command Center instead of closing it.
 * `items` filters in-memory contributions; `workspace-files` delegates to Command Center's
 * daemon-backed workspace file search so `Cmd+P` and the `Search files` action share one view.
 */
export type CommandCenterSublist =
  | {
      kind: "items";
      id: string;
      title: string;
      placeholder: string;
      items: readonly CommandCenterContribution[];
    }
  | {
      kind: "workspace-files";
      id: string;
      title: string;
      placeholder: string;
    };

export interface CommandCenterActionPresentation {
  kind: "action";
  title: string;
  subtitle?: string;
  /** Quiet current value shown on the trailing side (never matched by top-level search). */
  value?: string;
  /** Marks the currently active action item (for example, the active agent profile) while remaining runnable. */
  current?: boolean;
  sectionTitle?: string;
  icon?: CommandCenterIcon;
  shortcutKeys?: ShortcutKey[][];
  testId?: string;
}

export interface CommandCenterChoicePresentation {
  kind: "choice";
  path: readonly [string, ...string[]];
  icon?: CommandCenterIcon;
  selected: boolean;
  /** Quiet trailing hint explaining why the choice cannot currently run (e.g. host offline). */
  hint?: string;
  testId?: string;
}

export type CommandCenterContributionPresentation =
  | CommandCenterActionPresentation
  | CommandCenterChoicePresentation;

type CommandCenterContributionEffect =
  | {
      run(): void | Promise<void>;
      sublist?: undefined;
    }
  | {
      sublist: CommandCenterSublist;
      run?: undefined;
    };

interface CommandCenterContributionBase {
  id: string;
  group: string;
  groupRank: number;
  rank: number;
  keywords: readonly string[];
  visibility: "always" | "query";
  /** Visible for reference, but selecting it does not run or close Command Center. */
  disabled?: boolean;
  presentation: CommandCenterContributionPresentation;
}

export type CommandCenterContribution = CommandCenterContributionBase &
  CommandCenterContributionEffect;

export interface CommandCenterContributionSnapshot {
  contributions: readonly CommandCenterContribution[];
}

export interface CommandCenterRegistrationOwner {
  sourceId: string;
  token: symbol;
}

export interface CommandCenterRegistration {
  owner: CommandCenterRegistrationOwner;
  contributions: readonly CommandCenterContribution[];
}
