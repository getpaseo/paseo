import { createContext } from "react";
import type { LinkPressEvent } from "react-native-enriched-markdown";

/**
 * How a Web link is presented: an address the browser can follow, a same-document heading anchor,
 * a press with no address to navigate to, or plain text that does nothing yet or ever.
 */
export type LinkMode = "navigate" | "heading" | "press" | "inert";

export const LinkModeContext = createContext<(link: LinkPressEvent) => LinkMode>(() => "navigate");
