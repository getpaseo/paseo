import type { RefObject } from "react";
import type { View } from "react-native";
import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";

// Native layouts never show workspaces side by side, so nothing can be dropped on the deck.

export function useWorkspaceDeckDropTarget(_ref: RefObject<View | null>, _enabled: boolean): void {}

export function useWorkspaceRowDeckDrag(
  _ref: RefObject<View | null>,
  _target: ActiveWorkspaceSelection,
  _enabled: boolean,
): void {}
