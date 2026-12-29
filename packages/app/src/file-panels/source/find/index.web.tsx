import { useCallback, useRef, useSyncExternalStore, type RefObject } from "react";
import type { EditorView } from "@codemirror/view";
import type { View as ViewInstance } from "react-native";
import type { PaneFindHandle } from "@/pane-find";
import { usePaneFocus } from "@/panels/pane-context";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { FileFindModel } from "./model.web";
import { FileFindOverlay } from "./overlay";
import { useFileFindShortcut } from "./shortcut";

export { FileFindModel } from "./model.web";

export function FileFind({
  model,
  editor,
}: {
  model: FileFindModel;
  editor: RefObject<EditorView | null>;
}) {
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  const widget = useRef<PaneFindHandle>(null);
  const { isInteractive } = usePaneFocus();
  const active = useRetainedPanelActive();
  // RN Web hands the underlying DOM element to a View ref; the model measures it.
  const setWidgetNode = useCallback(
    (node: ViewInstance | null) => model.setWidgetNode(node as unknown as HTMLElement | null),
    [model],
  );
  const open = useCallback(() => {
    model.open(editor.current);
    widget.current?.focus();
    return true;
  }, [editor, model]);
  useFileFindShortcut({ active: isInteractive && active, onShortcut: open });

  return (
    <FileFindOverlay
      ref={widget}
      state={state}
      widgetRef={setWidgetNode}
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
