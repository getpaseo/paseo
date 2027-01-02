import type { MessageRegion } from "../../strategy";

/** What a surface drew for the query it was given. */
export interface FindReport {
  query: string;
  count: number;
  activeIndex?: number;
  /** The highlighted occurrence, relative to the surface. */
  activeRect?: { top: number; height: number };
}

/**
 * What a renderer needs to take part in find: search `findQuery` in what it draws, highlight the
 * `findActiveIndex`th match (none for -1), and report both back. `EnrichedMarkdownText` takes
 * these props as they are.
 */
export interface FindSurfaceProps {
  findQuery?: string;
  findActiveIndex?: number;
  onFindResult?: (report: FindReport) => void;
}

export interface FindSurface {
  getProps(): FindSurfaceProps;
  subscribe(listener: () => void): () => void;
  attach(): () => void;
}

interface SurfaceSource {
  messageId: string;
  rowId: string;
  /** The surface's top, relative to its row. */
  offset(): number;
}

interface Surface extends FindSurface, SurfaceSource {
  activeIndex: number;
  report: FindReport | null;
  props: FindSurfaceProps;
  listeners: Set<() => void>;
}

const NO_FIND: FindSurfaceProps = {};

/**
 * Find across the surfaces of one message. A message can be drawn by several of them (a code
 * fence splits its Markdown), and each only knows its own matches, so this counts them in screen
 * order and hands the message's active occurrence to the one surface that draws it.
 *
 * Renderers answer asynchronously: a report counts only while it names the query and the
 * occurrence its surface was last given.
 */
export class MessageFindSurfaces {
  private messageId: string | null = null;
  private query = "";
  private occurrence: number | null = null;
  private surfaces = new Set<Surface>();
  private rows = new Set<{ messageId: string }>();

  /** Searches a message. A null `occurrence` counts without highlighting. */
  show(messageId: string, query: string, occurrence: number | null) {
    this.messageId = messageId;
    this.query = query;
    this.occurrence = occurrence;
    this.update();
  }

  clear() {
    this.occurrence = null;
    this.update();
  }

  /** A row of the message is on screen, along with every surface it mounted with. */
  mountRow(messageId: string): () => void {
    const row = { messageId };
    this.rows.add(row);
    return () => {
      this.rows.delete(row);
    };
  }

  /** The message's rendered match count, or null until all of it has been drawn and searched. */
  count(messageId: string): number | null {
    if (messageId !== this.messageId) return null;
    if (![...this.rows].some((row) => row.messageId === messageId)) return null;
    let total = 0;
    for (const surface of this.drawn()) {
      if (surface.report?.query !== this.query) return null;
      total += surface.report.count;
    }
    return total;
  }

  /**
   * The highlighted occurrence once its surface has drawn it, else null. `region` is null when
   * the renderer could not place it.
   */
  active(): { region: MessageRegion | null } | null {
    const surface = this.drawn().find((candidate) => candidate.activeIndex >= 0);
    if (!surface || surface.report?.query !== this.query) return null;
    if (surface.report.activeIndex !== surface.activeIndex) return null;
    const rect = surface.report.activeRect;
    if (!rect) return { region: null };
    return {
      region: { rowId: surface.rowId, top: surface.offset() + rect.top, height: rect.height },
    };
  }

  createSurface(source: SurfaceSource): FindSurface {
    const surface: Surface = {
      ...source,
      activeIndex: -1,
      report: null,
      props: NO_FIND,
      listeners: new Set(),
      getProps: () => this.props(surface),
      subscribe: (listener) => {
        surface.listeners.add(listener);
        return () => {
          surface.listeners.delete(listener);
        };
      },
      attach: () => {
        this.surfaces.add(surface);
        this.update();
        return () => {
          this.surfaces.delete(surface);
          this.update();
        };
      },
    };
    return surface;
  }

  /** The attached surfaces of the searched message, top to bottom. */
  private drawn(): Surface[] {
    return [...this.surfaces]
      .filter((surface) => surface.messageId === this.messageId)
      .sort((a, b) => a.offset() - b.offset());
  }

  private props(surface: Surface): FindSurfaceProps {
    if (surface.messageId !== this.messageId) {
      surface.props = NO_FIND;
    } else if (
      surface.props.findQuery !== this.query ||
      surface.props.findActiveIndex !== surface.activeIndex
    ) {
      surface.props = {
        findQuery: this.query,
        findActiveIndex: surface.activeIndex,
        onFindResult: (report) => this.receive(surface, report),
      };
    }
    return surface.props;
  }

  private receive(surface: Surface, report: FindReport) {
    if (surface.messageId !== this.messageId || report.query !== this.query) return;
    if ((report.activeIndex ?? -1) !== surface.activeIndex) return;
    surface.report = report;
    this.update();
  }

  private update() {
    let remaining = this.occurrence ?? -1;
    for (const surface of this.drawn()) {
      const count = surface.report?.query === this.query ? surface.report.count : 0;
      surface.activeIndex = remaining >= 0 && remaining < count ? remaining : -1;
      if (remaining >= 0) remaining -= count;
    }
    for (const surface of this.surfaces) {
      const previous = surface.props;
      if (this.props(surface) !== previous) surface.listeners.forEach((listener) => listener());
    }
  }
}
