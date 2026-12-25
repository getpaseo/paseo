import { createContext } from "react";

/** Shared streaming state for the web link renderer (pending links). */
export const MarkdownStreamingContext = createContext(false);
