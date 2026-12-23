import type {
  TerminalLocalFileLinkSource,
  TerminalLocalFileLinkTarget,
} from "../../components/terminal-emulator-contract";
import { resolveTerminalLocalLinks } from "../local-links/resolve-terminal-local-links";

/** A line the pointer came to in the view. Offsets are into `text`. */
export interface TerminalLinkLine {
  line: number;
  text: string;
  /** The targets of its OSC 8 links. */
  hyperlinkUris: readonly string[];
  /** A start and an end for each. */
  hyperlinkSpans: readonly number[];
}

export interface TerminalLinkClick {
  line: number;
  /** Where the clicked link starts in the line. */
  offset: number;
  /** The click asked to open it beside what is shown. */
  side: boolean;
}

export interface TerminalLinkPorts {
  /** Tells the view what to underline: a start and an end for each link. */
  showLinks(line: number, spans: number[]): void;
  openUrl(url: string): void;
  resolveFile(source: TerminalLocalFileLinkSource): Promise<TerminalLocalFileLinkTarget | null>;
  openFile(target: TerminalLocalFileLinkTarget, disposition: "main" | "side"): void;
}

interface Link {
  start: number;
  end: number;
  open(disposition: "main" | "side"): void;
}

// From @xterm/addon-web-links (MIT), so that the same text is a URL here as in
// the web terminal. It leaves out the punctuation and brackets around one.
const URL_PATTERN = /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~[\]`()<>]/g;
const WEB_URI = /^https?:/i;

/**
 * What the hovered line of one view links to. As in the web terminal, an OSC 8
 * link wins over a URL in the text, and a URL over a file.
 */
export class TerminalLinks {
  private hovered: { line: number; links: Link[] } | null = null;

  constructor(private readonly ports: TerminalLinkPorts) {}

  async hover(line: TerminalLinkLine): Promise<void> {
    const hovered = { line: line.line, links: [] as Link[] };
    this.hovered = hovered;
    for (const link of [...this.hyperlinks(line), ...this.urls(line.text)]) {
      addUnlessOverlapping(hovered.links, link);
    }
    this.show(hovered);

    const files = await this.files(line.text);
    // The pointer may have moved on while the workspace was asked.
    if (this.hovered !== hovered) return;
    const known = hovered.links.length;
    for (const link of files) {
      addUnlessOverlapping(hovered.links, link);
    }
    if (hovered.links.length > known) this.show(hovered);
  }

  click({ line, offset, side }: TerminalLinkClick): void {
    if (this.hovered?.line !== line) return;
    const link = this.hovered.links.find((candidate) => candidate.start === offset);
    link?.open(side ? "side" : "main");
  }

  /** Drops the hovered line, along with what is still being resolved for it. */
  forget(): void {
    this.hovered = null;
  }

  private show({ line, links }: { line: number; links: Link[] }): void {
    this.ports.showLinks(
      line,
      links.flatMap(({ start, end }) => [start, end]),
    );
  }

  private hyperlinks({ hyperlinkUris, hyperlinkSpans }: TerminalLinkLine): Link[] {
    return hyperlinkUris.flatMap((uri, index) =>
      WEB_URI.test(uri)
        ? [this.urlLink(uri, hyperlinkSpans[index * 2], hyperlinkSpans[index * 2 + 1])]
        : [],
    );
  }

  private urls(text: string): Link[] {
    return Array.from(text.matchAll(URL_PATTERN))
      .filter((match) => isUrl(match[0]))
      .map((match) => this.urlLink(match[0], match.index, match.index + match[0].length));
  }

  private urlLink(url: string, start: number, end: number): Link {
    return { start, end, open: () => this.ports.openUrl(url) };
  }

  private async files(text: string): Promise<Link[]> {
    try {
      const files = await resolveTerminalLocalLinks(text, (source) =>
        this.ports.resolveFile(source),
      );
      return files.map(({ start, end, target }) => ({
        start,
        end,
        open: (disposition) => this.ports.openFile(target, disposition),
      }));
    } catch (error) {
      console.warn("[terminal] failed to resolve the files of a line", error);
      return [];
    }
  }
}

function addUnlessOverlapping(links: Link[], link: Link): void {
  const overlaps = links.some((other) => link.start < other.end && link.end > other.start);
  if (!overlaps) links.push(link);
}

/** The second check of the web terminal: `text` starts as the URL it parses to. */
function isUrl(text: string): boolean {
  try {
    const { protocol, username, password, host } = new URL(text);
    let user = username;
    if (username && password) user = `${username}:${password}`;
    const base = user ? `${protocol}//${user}@${host}` : `${protocol}//${host}`;
    return text.toLocaleLowerCase().startsWith(base.toLocaleLowerCase());
  } catch {
    return false;
  }
}
