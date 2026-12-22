import { createContext } from "react";

/** Shared streaming state for Markdown sub-renderers (pending links, Mermaid diagrams). */
export const MarkdownStreamingContext = createContext(false);
