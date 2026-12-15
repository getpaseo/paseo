import type { RefObject } from "react";
import type { ScrollView } from "react-native";

// The platform files provide the runtime implementation; this declaration keeps the
// extensionless import typed for TypeScript, whose resolver does not select .web/.native files.
export declare function useWorkspaceTabsScroll(
  enabled: boolean,
  activeTabKey: string | null,
): RefObject<ScrollView | null>;
