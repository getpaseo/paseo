import type { LucideIcon } from "lucide-react-native";
import Archive from "lucide-react-native/icons/archive";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import Blocks from "lucide-react-native/icons/blocks";
import CalendarClock from "lucide-react-native/icons/calendar-clock";
import ChevronUp from "lucide-react-native/icons/chevron-up";
import CircleGauge from "lucide-react-native/icons/circle-gauge";
import CircleHelp from "lucide-react-native/icons/circle-question-mark";
import Ellipsis from "lucide-react-native/icons/ellipsis";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import ListFilter from "lucide-react-native/icons/list-filter";
import Menu from "lucide-react-native/icons/menu";
import Plus from "lucide-react-native/icons/plus";
import Search from "lucide-react-native/icons/search";
import Server from "lucide-react-native/icons/server";
import Settings from "lucide-react-native/icons/settings";
import X from "lucide-react-native/icons/x";
import type { ComponentType } from "react";
import {
  RoundedSidebarLeftIcon,
  RoundedSidebarRightIcon,
  RoundedTabFrameIcon,
} from "./rounded-frame";
import type { IconSymbol } from "./symbol-optics";

export type IconComponent = ComponentType<{ size: number; color: string }>;

export interface IconSpec {
  lucide: LucideIcon | IconComponent;
  /** Drawn on iOS. Omit it to draw the Lucide glyph there too. */
  sfSymbol?: IconSymbol;
  /** The first iOS version with the symbol. Omit it when iOS 16.4, the oldest we run on, has it. */
  minIosVersion?: number;
}

export const ICONS = {
  menu: { lucide: Menu, sfSymbol: "line.3.horizontal" },
  "sidebar-left": { lucide: RoundedSidebarLeftIcon, sfSymbol: "sidebar.leading" },
  "sidebar-right": { lucide: RoundedSidebarRightIcon, sfSymbol: "sidebar.trailing" },
  more: { lucide: Ellipsis, sfSymbol: "ellipsis" },
  back: { lucide: ArrowLeft, sfSymbol: "chevron.backward" },
  close: { lucide: X, sfSymbol: "xmark" },
  search: { lucide: Search, sfSymbol: "magnifyingglass" },
  settings: { lucide: Settings, sfSymbol: "gearshape" },
  filter: { lucide: ListFilter, sfSymbol: "line.3.horizontal.decrease" },
  hosts: { lucide: Server, sfSymbol: "server.rack" },
  plus: { lucide: Plus, sfSymbol: "plus" },
  "add-project": { lucide: FolderPlus, sfSymbol: "folder.badge.plus" },
  schedules: { lucide: CalendarClock, sfSymbol: "calendar.badge.clock" },
  archive: { lucide: Archive, sfSymbol: "archivebox" },
  plugins: { lucide: Blocks, sfSymbol: "puzzlepiece.extension" },
  help: { lucide: CircleHelp, sfSymbol: "questionmark.circle" },
  usage: { lucide: CircleGauge, sfSymbol: "gauge.with.needle", minIosVersion: 17 },
  "chevron-up": { lucide: ChevronUp, sfSymbol: "chevron.up" },
  tabs: { lucide: RoundedTabFrameIcon, sfSymbol: "square" },
} as const satisfies Record<string, IconSpec>;

export type IconName = keyof typeof ICONS;

/** An app icon by name, or a component for an icon the app has no name for, such as a plugin's. */
export type IconSource = IconName | IconComponent;

/** Decides once, for every wrapper that takes an `IconSource`, what it draws. */
export function iconSpec(source: IconSource): IconSpec {
  return typeof source === "string" ? ICONS[source] : { lucide: source };
}

/** The Lucide glyph of a named icon, for rows that draw Lucide on every platform. */
export function lucideIcon<Name extends IconName>(name: Name): (typeof ICONS)[Name]["lucide"] {
  return ICONS[name].lucide;
}

/**
 * The SF Symbol to draw, or null to draw Lucide. `SymbolView` renders nothing for a symbol the
 * system lacks and never shows its own `fallback`, so availability is decided here.
 */
export function nativeSymbol(spec: IconSpec, iosVersion: string): IconSymbol | null {
  if (!spec.sfSymbol) return null;
  if (spec.minIosVersion && Number.parseFloat(iosVersion) < spec.minIosVersion) return null;
  return spec.sfSymbol;
}
