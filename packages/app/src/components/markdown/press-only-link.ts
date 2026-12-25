import { createContext } from "react";
import type { LinkPressEvent } from "react-native-enriched-markdown";

/** Whether a link only runs a press handler, with no address a browser could navigate to. */
export const PressOnlyLinkContext = createContext<(link: LinkPressEvent) => boolean>(() => false);
