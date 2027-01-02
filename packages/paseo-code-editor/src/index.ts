import { Commands } from "./CodeEditorViewNativeComponent";

export { default as CodeEditorView } from "./CodeEditorViewNativeComponent";
export type { AppShortcut, NativeProps } from "./CodeEditorViewNativeComponent";

// React Native codegen reserves the export name `Commands` for the module that declares them.
export const CodeEditorViewCommands = Commands;
