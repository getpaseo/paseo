import { createContext } from "react";

/** Shared opt-in flag for allowing `paseo://` links in Markdown sub-renderers (fail-closed). */
export const MarkdownPaseoLinksContext = createContext(false);
