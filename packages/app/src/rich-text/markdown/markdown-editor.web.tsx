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

let sharedEngineLoad: Promise<MarkdownEngine | null> | null = null;

/** The engine, or null when it failed to load; the next load tries again. */
function loadMarkdownEngine(): Promise<MarkdownEngine | null> {
  sharedEngineLoad ??= import("../engine/markdown.web").catch(() => {
    sharedEngineLoad = null;
    return null;
  });
  return sharedEngineLoad;
}

export function MarkdownEditor(props: MarkdownEditorProps): ReactElement {
  // One load per editor, held above the boundary that suspends on it: a failure stands until the
  // editor mounts again, instead of every render loading the engine again.
  const [engineLoad] = useState(loadMarkdownEngine);
  return (
    <Suspense fallback={props.placeholder}>
      <LoadedMarkdownEditor engineLoad={engineLoad} {...props} />
    </Suspense>
  );
}

function LoadedMarkdownEditor({
  engineLoad,
  ...props
}: MarkdownEditorProps & { engineLoad: Promise<MarkdownEngine | null> }): ReactElement {
  const engine = use(engineLoad);
  if (!engine) {
    return (
      <UnavailableMarkdownEditor
        fallback={props.fallback}
        onReadOnlyChange={props.onReadOnlyChange}
      />
    );
  }
  return <CheckedMarkdownEditor engine={engine} {...props} />;
}

/** The engine failed to load: the fallback shows, and the caller learns why. */
function UnavailableMarkdownEditor({
  fallback,
  onReadOnlyChange,
}: Pick<MarkdownEditorProps, "fallback" | "onReadOnlyChange">): ReactElement {
  useLayoutEffect(() => {
    onReadOnlyChange("unavailable");
  }, [onReadOnlyChange]);
  return fallback;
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
      onBlocksRestore={editing.restore}
      onSave={props.onSave}
      renderImage={props.renderImage}
      renderBlockCorner={props.renderBlockCorner}
      highlightCode={props.highlightCode}
      linkAttributes={props.linkAttributes}
      onOpenLink={props.onOpenLink}
      onLinkContextMenu={props.onLinkContextMenu}
      appearance={props.appearance}
      testID={props.testID}
    />
  );
}
