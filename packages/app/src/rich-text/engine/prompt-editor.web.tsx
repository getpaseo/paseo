import { EditorContent, useEditor } from "@tiptap/react";
import { useImperativeHandle, useLayoutEffect, useState, type ReactElement } from "react";
import type { PromptEditorProps } from "../prompt/types";
import { promptHostStyle } from "./prompt-editor-styles.web";
import { PromptSession } from "./prompt-session.web";

// The engine-backed prompt editor for the web. The session owns the editor's behavior; this
// component mounts the editor and hands the session the caller's latest props.

export function EnginePromptEditor(props: PromptEditorProps): ReactElement {
  const [session] = useState(() => new PromptSession(props));
  const editor = useEditor(session.editorOptions);

  useLayoutEffect(() => {
    // A screen that suspends while it mounts can commit the editor its first render built, which
    // the engine already destroyed because that render never mounted. The engine builds a new
    // one at once, and this effect attaches that.
    if (!editor || editor.isDestroyed) return;
    return session.attach(editor);
  }, [editor, session]);

  useLayoutEffect(() => {
    session.update(props);
  });

  useImperativeHandle(props.ref, () => session.handle, [session]);

  return <EditorContent editor={editor} style={promptHostStyle(props)} />;
}
