import { useCallback, useRef, useSyncExternalStore } from "react";
import type { LayoutChangeEvent } from "react-native";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { usePaneFindShortcut, type PaneFindHandle } from "@/pane-find";
import { usePaneFocus } from "@/panels/pane-context";
import { GpuiFileFindModel } from "./model.gpui";
import { FileFindOverlay } from "./overlay";

export { GpuiFileFindModel, type GpuiSearchResult, type NativeFindTarget } from "./model.gpui";

export function FileFind({ model }: { model: GpuiFileFindModel }) {
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  const widget = useRef<PaneFindHandle>(null);
  const { isInteractive } = usePaneFocus();
  const active = useRetainedPanelActive();

  const open = useCallback(() => {
    model.open();
    widget.current?.focus();
    return true;
  }, [model]);
  usePaneFindShortcut({ active: isInteractive && active, onShortcut: open });

  const handleWidgetLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      model.setWidgetSize(width, height);
    },
    [model],
  );

  return (
    <FileFindOverlay
      ref={widget}
      state={state}
      onWidgetLayout={handleWidgetLayout}
      onQueryChange={model.setSearch}
      onNext={model.next}
      onPrevious={model.previous}
      onClose={model.close}
      onReplacementChange={model.setReplacement}
      onReplace={model.replace}
      onReplaceAll={model.replaceAll}
    />
  );
}
