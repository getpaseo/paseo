/*
 * Adapted from MIT-licensed upstream terminal link provider behavior.
 * Copyright (c) Microsoft Corporation.
 */

import type { IBufferCell, IBufferRange, ILink, ILinkProvider, Terminal } from "@xterm/xterm";
import type {
  TerminalLocalFileLinkSource,
  TerminalLocalFileLinkTarget,
} from "@/components/terminal-emulator-contract";
import { MAX_LINK_LENGTH, resolveTerminalLocalLinks } from "./resolve-terminal-local-links";

export interface TerminalLocalFileLinkProviderOptions {
  resolveLink: (source: TerminalLocalFileLinkSource) => Promise<TerminalLocalFileLinkTarget | null>;
  openLink: (
    target: TerminalLocalFileLinkTarget,
    disposition: "main" | "side",
    event: MouseEvent,
  ) => void;
}

export function createTerminalLocalFileLinkProvider(
  terminal: Terminal,
  options: TerminalLocalFileLinkProviderOptions,
): ILinkProvider {
  return new TerminalLocalFileLinkProvider(terminal, options);
}

class TerminalLocalFileLinkProvider implements ILinkProvider {
  private readonly activeRequests = new Map<number, Promise<ILink[]>>();

  constructor(
    private readonly terminal: Terminal,
    private readonly options: TerminalLocalFileLinkProviderOptions,
  ) {}

  async provideLinks(
    bufferLineNumber: number,
    callback: (links: ILink[] | undefined) => void,
  ): Promise<void> {
    let activeRequest = this.activeRequests.get(bufferLineNumber);
    if (activeRequest) {
      callback(await activeRequest);
      return;
    }

    activeRequest = this.provideLinksForLine(bufferLineNumber);
    this.activeRequests.set(bufferLineNumber, activeRequest);
    const links = await activeRequest;
    this.activeRequests.delete(bufferLineNumber);
    callback(links.length > 0 ? links : undefined);
  }

  private async provideLinksForLine(bufferLineNumber: number): Promise<ILink[]> {
    const windowed = getWindowedLineContent(this.terminal, bufferLineNumber - 1);
    if (!windowed) {
      return [];
    }

    const found = await resolveTerminalLocalLinks(windowed.text, this.options.resolveLink);
    return found.flatMap(({ start, end, source, target }) => {
      const range = toBufferRange({
        terminal: this.terminal,
        startLine: windowed.startLine,
        startIndex: start,
        endIndex: end,
      });
      return range ? [createLocalFileLink({ range, source, target, options: this.options })] : [];
    });
  }
}

function createLocalFileLink(input: {
  range: IBufferRange;
  source: TerminalLocalFileLinkSource;
  target: TerminalLocalFileLinkTarget;
  options: TerminalLocalFileLinkProviderOptions;
}): ILink {
  return {
    range: input.range,
    text: input.source.text,
    decorations: {
      pointerCursor: true,
      underline: true,
    },
    activate: (event) => {
      event.preventDefault();
      const disposition = event.metaKey || event.ctrlKey ? "side" : "main";
      input.options.openLink(input.target, disposition, event);
    },
  };
}

function getWindowedLineContent(
  terminal: Terminal,
  requestedLine: number,
): { text: string; startLine: number } | null {
  let startLine = requestedLine;
  let endLine = requestedLine;
  const line = terminal.buffer.active.getLine(requestedLine);
  if (!line) {
    return null;
  }

  const lineStrings: string[] = [];
  let contextLength = 0;
  while (
    startLine > 0 &&
    terminal.buffer.active.getLine(startLine)?.isWrapped &&
    contextLength < MAX_LINK_LENGTH
  ) {
    startLine -= 1;
    const previous = terminal.buffer.active.getLine(startLine);
    if (!previous) {
      break;
    }
    contextLength += previous.translateToString(true).length;
  }

  for (let y = startLine; y <= endLine; y += 1) {
    const current = terminal.buffer.active.getLine(y);
    if (current) {
      lineStrings.push(current.translateToString(true));
    }
  }

  contextLength = 0;
  while (
    endLine + 1 < terminal.buffer.active.length &&
    terminal.buffer.active.getLine(endLine + 1)?.isWrapped &&
    contextLength < MAX_LINK_LENGTH
  ) {
    endLine += 1;
    const next = terminal.buffer.active.getLine(endLine);
    if (!next) {
      break;
    }
    const nextText = next.translateToString(true);
    contextLength += nextText.length;
    lineStrings.push(nextText);
  }

  return {
    text: lineStrings.join(""),
    startLine,
  };
}

function toBufferRange(input: {
  terminal: Terminal;
  startLine: number;
  startIndex: number;
  endIndex: number;
}): IBufferRange | null {
  const start = mapStringOffsetToBuffer(input.terminal, input.startLine, input.startIndex);
  if (!start) {
    return null;
  }
  const end = mapStringOffsetToBuffer(input.terminal, input.startLine, input.endIndex);
  if (!start || !end) {
    return null;
  }

  return {
    start: { x: start.x + 1, y: start.y + 1 },
    end: { x: end.x, y: end.y + 1 },
  };
}

function mapStringOffsetToBuffer(
  terminal: Terminal,
  startLine: number,
  offset: number,
): { y: number; x: number } | null {
  const buffer = terminal.buffer.active;
  const cell = buffer.getNullCell();
  let y = startLine;
  let charsRemaining = offset;

  while (true) {
    const line = buffer.getLine(y);
    if (!line) {
      return null;
    }
    for (let column = 0; column < line.length; column += 1) {
      if (charsRemaining <= 0) {
        return { y, x: column };
      }
      const currentCell = line.getCell(column, cell) as IBufferCell | undefined;
      const chars = currentCell?.getChars() ?? "";
      const width = currentCell?.getWidth() ?? 0;
      if (width) {
        charsRemaining -= chars.length || 1;
        if (
          isWrappedWideCharacterContinuation({
            buffer,
            cell,
            lineLength: line.length,
            column,
            y,
            chars,
          })
        ) {
          charsRemaining += 1;
        }
      }
      if (charsRemaining <= 0) {
        return { y, x: column + width };
      }
    }
    if (charsRemaining <= 0) {
      return { y, x: line.length };
    }
    y += 1;
  }
}

function isWrappedWideCharacterContinuation(input: {
  buffer: Terminal["buffer"]["active"];
  cell: IBufferCell;
  lineLength: number;
  column: number;
  y: number;
  chars: string;
}): boolean {
  if (input.column !== input.lineLength - 1 || input.chars !== "") {
    return false;
  }
  const nextLine = input.buffer.getLine(input.y + 1);
  const nextCell = nextLine?.getCell(0, input.cell);
  return Boolean(nextLine?.isWrapped && nextCell?.getWidth() === 2);
}
