import { EditorContent, useEditor } from "@tiptap/react";
import { useImperativeHandle, useLayoutEffect, useMemo, useState, type ReactElement } from "react";
import type { PromptEditorProps } from "../prompt/types";
import { promptHostStyle } from "./prompt-editor-styles.web";
import { PromptSession } from "./prompt-session.web";

// The engine-backed prompt editor for the web. The session owns the editor's behavior; this
// component mounts the editor and hands the session the caller's latest props.

export function EnginePromptEditor(props: PromptEditorProps): ReactElement {
  const [session] = useState(() => new PromptSession(props));
  const editor = useEditor(session.editorOptions);

  useLayoutEffect(() => {
    if (!editor) return;
    return session.attach(editor);
  }, [editor, session]);

  useLayoutEffect(() => {
    session.update(props);
  });

  useImperativeHandle(props.ref, () => session.handle, [session]);

  const hostStyle = useMemo(() => promptHostStyle(props.fullscreen), [props.fullscreen]);
  return <EditorContent editor={editor} style={hostStyle} />;
}
