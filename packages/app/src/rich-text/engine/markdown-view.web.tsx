import { EditorContent, useEditor } from "@tiptap/react";
import { useLayoutEffect, useState, type ReactElement } from "react";
import type { MarkdownEngineViewProps } from "../markdown/codec";
import { MarkdownViewSession } from "./markdown-session.web";

// The engine-backed Markdown view for the web. The session owns the editor's behavior; this
// component mounts the editor and hands the session the caller's latest props.

export function EngineMarkdownView(props: MarkdownEngineViewProps): ReactElement {
  const [session] = useState(() => new MarkdownViewSession(props));
  const editor = useEditor(session.editorOptions);

  useLayoutEffect(() => {
    // An editor the engine destroyed because its render never mounted is replaced at once; the
    // replacement is attached on the next run.
    if (!editor || editor.isDestroyed) return;
    return session.attach(editor);
  }, [editor, session]);

  useLayoutEffect(() => {
    session.update(props);
  });

  return <EditorContent editor={editor} />;
}
