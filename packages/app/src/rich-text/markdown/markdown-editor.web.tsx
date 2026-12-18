import {
  Suspense,
  use,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { MarkdownEditing } from "./markdown-editing";
import type { MarkdownEditorProps } from "./types";

// The web Markdown editor. The engine's Markdown code loads on first use; until it has, and until
// the first value is checked, the caller's placeholder holds the editor's place.

type MarkdownEngine = typeof import("../engine/markdown.web");

let engineLoad: Promise<MarkdownEngine | null> | null = null;

/** The engine, or null when it failed to load; the next editor to mount tries again. */
function loadMarkdownEngine(): Promise<MarkdownEngine | null> {
  engineLoad ??= import("../engine/markdown.web").catch(() => {
    engineLoad = null;
    return null;
  });
  return engineLoad;
}

export function MarkdownEditor(props: MarkdownEditorProps): ReactElement {
  return (
    <Suspense fallback={props.placeholder}>
      <LoadedMarkdownEditor {...props} />
    </Suspense>
  );
}

function LoadedMarkdownEditor(props: MarkdownEditorProps): ReactElement {
  const engine = use(loadMarkdownEngine());
  if (!engine) return props.fallback;
  return <CheckedMarkdownEditor engine={engine} {...props} />;
}

function CheckedMarkdownEditor({
  engine,
  ...props
}: MarkdownEditorProps & { engine: MarkdownEngine }): ReactElement {
  const [editing] = useState(() => new MarkdownEditing(engine.markdownCodec));
  // Checked before paint, so an ineligible value never shows as editable.
  useLayoutEffect(() => {
    editing.update(props);
  });
  const state = useSyncExternalStore(editing.subscribe, editing.getSnapshot);

  if (state.kind === "checking") return props.placeholder;
  if (state.kind === "read-only") return props.fallback;
  return (
    <engine.EngineMarkdownView
      source={state.source}
      revision={state.revision}
      onLoad={editing.load}
      onBlocksChange={editing.edit}
      onSave={props.onSave}
      renderImage={props.renderImage}
      highlightCode={props.highlightCode}
      onOpenLink={props.onOpenLink}
      appearance={props.appearance}
      testID={props.testID}
    />
  );
}
