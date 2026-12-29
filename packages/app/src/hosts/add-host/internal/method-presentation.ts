import type { ComponentType } from "react";
import ClipboardPaste from "lucide-react-native/icons/clipboard-paste";
import Link2 from "lucide-react-native/icons/link-2";
import QrCode from "lucide-react-native/icons/qr-code";
import Terminal from "lucide-react-native/icons/terminal";
import type { AddHostMethod } from "./model";

interface AddHostMethodPresentation {
  icon: ComponentType<{ size: number; color: string }>;
  titleKey: string;
  descriptionKey: string;
}

/** How each method looks wherever the app offers it. */
export const ADD_HOST_METHOD_PRESENTATION: Record<AddHostMethod, AddHostMethodPresentation> = {
  direct: {
    icon: Link2,
    titleKey: "pairing.connectionMethods.direct.title",
    descriptionKey: "pairing.connectionMethods.direct.description",
  },
  ssh: {
    icon: Terminal,
    titleKey: "pairing.connectionMethods.remoteSsh.title",
    descriptionKey: "pairing.connectionMethods.remoteSsh.description",
  },
  scan: {
    icon: QrCode,
    titleKey: "pairing.connectionMethods.scanQr.title",
    descriptionKey: "pairing.connectionMethods.scanQr.description",
  },
  link: {
    icon: ClipboardPaste,
    titleKey: "pairing.connectionMethods.pasteLink.title",
    descriptionKey: "pairing.connectionMethods.pasteLink.description",
  },
};
