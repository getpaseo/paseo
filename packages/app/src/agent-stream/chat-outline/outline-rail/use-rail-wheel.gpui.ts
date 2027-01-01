import { useMemo } from "react";
import type { NativeSyntheticEvent, ViewProps } from "react-native";
import type { RailWheelEvent, UseRailWheelParams } from "./use-rail-wheel";

export type { RailWheelEvent, UseRailWheelParams } from "./use-rail-wheel";

const NO_PROPS: ViewProps = {};

/** GPUI's View delivers `onWheel`, which core React Native's ViewProps do not list. */
export function useRailWheel({ enabled, onWheel }: UseRailWheelParams): ViewProps {
  return useMemo(() => {
    if (!enabled) return NO_PROPS;
    return {
      onWheel: (event: NativeSyntheticEvent<RailWheelEvent>) => {
        event.preventDefault();
        onWheel(event.nativeEvent);
      },
    } as ViewProps;
  }, [enabled, onWheel]);
}
