import { useEffect, useRef, useState } from "react";
import { withUnistyles } from "react-native-unistyles";
import { FileFind, FileFindModel } from "../find/index.web";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Theme } from "@/styles/theme";
import type { WorkspaceFileLocation } from "@/workspace/file-open";
import { editorVisualThemeFrom, type EditorVisualTheme } from "../editor/contract";
import { editorTheme } from "../editor/extensions.web";
import { getLanguageForFile } from "../editor/language/index.web";
import { FilePanelLoading } from "../../loading";
import type { SourcePresentation } from "./presentation";

interface FileSourceViewProps {
  content: string;
  filename: string;
  location: WorkspaceFileLocation;
  navigationRevision: number;
  presentation: Exclude<SourcePresentation, "unsupported">;
}

const languageCompartment = new Compartment();
const themeCompartment = new Compartment();

/** A read-only source view for files Source does not edit. Shows Loading until the editor exists. */
function CodeMirrorSourceView({
  content,
  filename,
  location,
  navigationRevision,
  presentation,
  theme,
}: FileSourceViewProps & { theme: EditorVisualTheme }) {
  const [find] = useState(() => new FileFindModel());
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [ready, setReady] = useState(false);
  const initial = useRef({ content, filename, presentation, theme });

  useEffect(() => {
    if (!hostRef.current) return;
    const values = initial.current;
    const view = new EditorView({
      parent: hostRef.current,
      state: EditorState.create({
        doc: values.content,
        extensions: [
          find.extension,
          EditorState.readOnly.of(true),
          EditorView.contentAttributes.of({
            tabindex: "0",
            "aria-label": `Source for ${values.filename}`,
          }),
          EditorView.editable.of(false),
          languageCompartment.of(languageFor(values.filename, values.presentation)),
          themeCompartment.of(editorTheme(values.theme)),
        ],
      }),
    });
    viewRef.current = view;
    setReady(true);
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [find]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.doc.toString() === content) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content } });
  }, [content]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: [
        languageCompartment.reconfigure(languageFor(filename, presentation)),
        themeCompartment.reconfigure(editorTheme(theme)),
      ],
    });
  }, [filename, presentation, theme]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !location.lineStart) return;
    const line = Math.min(location.lineStart, view.state.doc.lines);
    const from = view.state.doc.line(line).from;
    view.dispatch({ effects: EditorView.scrollIntoView(from, { y: "center" }) });
  }, [location.lineStart, navigationRevision]);

  return (
    <div style={FRAME_STYLE}>
      <div ref={hostRef} data-testid="file-source-editor" style={HOST_STYLE} />
      <FileFind model={find} editor={viewRef} />
      {ready ? null : <FilePanelLoading />}
    </div>
  );
}

export const FileSourceView = withUnistyles(CodeMirrorSourceView, (theme: Theme) => ({
  theme: editorVisualThemeFrom(theme),
}));

function languageFor(filename: string, presentation: Exclude<SourcePresentation, "unsupported">) {
  if (presentation !== "highlighted") return [];
  return getLanguageForFile(filename)?.extension ?? [];
}

const FRAME_STYLE = {
  display: "flex",
  position: "relative",
  flex: 1,
  minHeight: 0,
  minWidth: 0,
} as const;
const HOST_STYLE = { flex: 1, minHeight: 0, overflow: "hidden" } as const;
