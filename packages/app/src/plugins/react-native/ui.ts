export {
  SettingsSection,
  SettingsCard,
  SettingsRow,
  SettingsSwitch,
  SettingsSelect,
  SettingsInput,
  SettingsAction,
} from "@/components/settings";

export { ExternalLink } from "@/components/ui/external-link";

export { SidebarFooterIcon } from "@/plugins/sidebar-items/footer-icon";
export { SidebarRow, SidebarSeparator } from "@/plugins/sidebar-items/kit";
export { ComposerPill } from "@/plugins/composer-pill-items/kit";
export { WorkspaceRowBadge } from "@/plugins/workspace-row-badge-items/kit";

export { DocumentFrame } from "@/file-panels/document-frame";

export { HtmlFrame } from "@/html-frame";

export { FilePanelLoading as Loading } from "@/file-panels/loading";

// COMPAT(pluginSettingsGroup): added in v0.13.0, remove after 2027-04-20
export { SettingsGroup } from "@/components/settings";

export { Icon, ProviderIcon } from "../icons";
export { ProjectIcon } from "./project-icon";
export { Action, Combobox, Select, Toggle } from "./composer-controls";
export { Modal } from "./modal";
export { ScrollView, FlatList } from "./scroll-view";
export { TextInput } from "./text-input";
export { copyText } from "./clipboard";
export { useToast } from "./toast";
export { StreamedText } from "./streamed-text";

export { Markdown } from "./markdown";
export { AgentChat } from "./agent-chat";

export { Overlay } from "./overlay";
export { pickFiles, pickImages } from "./media-picker";
export { openImagePreview } from "../image-preview/store";
