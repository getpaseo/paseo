import { createContext } from "react";
import type { MessageFindSurfaces } from "./message-surfaces";

/** The open find's surfaces, on the platforms whose renderers search their own text. */
export const ChatFindSurfaces = createContext<MessageFindSurfaces | null>(null);
