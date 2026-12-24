/*
 * Adapted from MIT-licensed upstream terminal link provider behavior.
 * Copyright (c) Microsoft Corporation.
 */

import type {
  TerminalLocalFileLinkSource,
  TerminalLocalFileLinkTarget,
} from "@/components/terminal-emulator-contract";
import {
  detectTerminalLocalLinks,
  type TerminalLinkSuffix,
  type TerminalParsedLink,
} from "./terminal-local-link-parsing";

const MAX_LINE_LENGTH = 2_000;
export const MAX_LINK_LENGTH = 500;
const MAX_RESOLVED_LINKS_IN_LINE = 10;

export interface TerminalLocalFileLink {
  /** Offsets of the linked text in the line. */
  start: number;
  end: number;
  source: TerminalLocalFileLinkSource;
  target: TerminalLocalFileLinkTarget;
}

/** The parts of a line of terminal text that name a file there is. */
export async function resolveTerminalLocalLinks(
  lineText: string,
  resolveLink: (source: TerminalLocalFileLinkSource) => Promise<TerminalLocalFileLinkTarget | null>,
): Promise<TerminalLocalFileLink[]> {
  if (lineText.length === 0 || lineText.length > MAX_LINE_LENGTH) {
    return [];
  }

  const links: TerminalLocalFileLink[] = [];
  for (const parsedLink of detectTerminalLocalLinks(lineText)) {
    if (parsedLink.path.text.length > MAX_LINK_LENGTH) {
      continue;
    }

    const source = toLinkSource(lineText, parsedLink);
    if (!source) {
      continue;
    }

    const target = await resolveLink(source);
    if (!target) {
      continue;
    }

    links.push({
      start: parsedLink.prefix?.index ?? parsedLink.path.index,
      end: getParsedLinkEndIndex(parsedLink),
      source,
      target,
    });
    if (links.length >= MAX_RESOLVED_LINKS_IN_LINE) {
      break;
    }
  }

  return links;
}

function toLinkSource(
  lineText: string,
  parsedLink: TerminalParsedLink,
): TerminalLocalFileLinkSource | null {
  const path = trimLikelyTrailingPunctuation(parsedLink.path.text);
  if (!path || path.length !== parsedLink.path.text.length) {
    return null;
  }

  const lineStart = parsedLink.suffix?.row;
  const lineEnd = parsedLink.suffix?.rowEnd;
  const text = formatLinkSourceText({ path, suffix: parsedLink.suffix });
  if (!text) {
    return null;
  }

  const rawLinkText = lineText.slice(
    parsedLink.prefix?.index ?? parsedLink.path.index,
    getParsedLinkEndIndex(parsedLink),
  );
  if (!rawLinkText.trim()) {
    return null;
  }

  return {
    text,
    path,
    ...(lineStart ? { lineStart } : {}),
    ...(lineEnd && lineStart && lineEnd >= lineStart ? { lineEnd } : {}),
  };
}

function formatLinkSourceText(input: { path: string; suffix?: TerminalLinkSuffix }): string | null {
  const { path, suffix } = input;
  if (!suffix?.row) {
    return path;
  }
  let text = `${path}:${suffix.row}`;
  if (suffix.col) {
    text += `:${suffix.col}`;
  }
  if (suffix.rowEnd) {
    text += `-${suffix.rowEnd}`;
    if (suffix.colEnd) {
      text += `:${suffix.colEnd}`;
    }
  }
  return text;
}

function trimLikelyTrailingPunctuation(value: string): string {
  return value.replace(/[\][["'.]+$/, "");
}

function getParsedLinkEndIndex(parsedLink: TerminalParsedLink): number {
  if (parsedLink.suffix) {
    return parsedLink.suffix.suffix.index + parsedLink.suffix.suffix.text.length;
  }
  return parsedLink.path.index + parsedLink.path.text.length;
}
