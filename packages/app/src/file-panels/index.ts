// FilePanelView is not exported here. It renders the CodeMirror editor, and this barrel is
// imported by the entry bundle (tab rows, settings). Import it from "@/file-panels/view".
export type { FilePanel } from "./panels";
export {
  useFilePanelChoice,
  useFilePanelChoiceSnapshot,
  useTabFilePanelChoice,
  type FilePanelChoice,
} from "./choice/hook";
export { FilePanelPicker } from "./choice/picker";
export { useFilePanelOpenWithMenu, type FilePanelOpenWithMenu } from "./choice/open-with";
export { DocumentFrame } from "./document-frame";
export { filePanelIcon, filePanelOptionLabel, filePanelSelectorLabel } from "./choice/presentation";
export { useFilePanelSettings, type FilePanelSettings } from "./settings/hook";
export type { FilePanelSettingsRow } from "./settings/rows";
