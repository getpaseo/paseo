import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { MarkdownRenderer, type MarkdownRendererProps } from "./renderer";

export type ReplyBodyProps = MarkdownRendererProps & { client?: DaemonClient | null };

export const ReplyBody = MarkdownRenderer;
