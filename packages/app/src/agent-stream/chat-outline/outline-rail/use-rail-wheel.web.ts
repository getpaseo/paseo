import { useEffect } from "react";
import type { ViewProps } from "react-native";
import type { UseRailWheelParams } from "./use-rail-wheel";

export type { RailWheelEvent, UseRailWheelParams } from "./use-rail-wheel";

const NO_PROPS: ViewProps = {};

// React registers `onWheel` as a passive listener, which cannot prevent the scroll.
export function useRailWheel({ enabled, railRef, onWheel }: UseRailWheelParams): ViewProps {
  useEffect(() => {
    const rail = railRef.current as unknown as HTMLElement | null;
    if (!enabled || !rail) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      onWheel(event);
    };
    rail.addEventListener("wheel", handleWheel, { passive: false });
    return () => rail.removeEventListener("wheel", handleWheel);
  }, [enabled, onWheel, railRef]);

  return NO_PROPS;
}
