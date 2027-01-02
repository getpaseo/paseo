import { createContext, type ReactElement } from "react";

/** A card a plugin draws in place of a link's tooltip. */
export interface HostLinkHoverCard {
  /** The card's content for the link's `http:` or `https:` destination. */
  render(href: string): ReactElement;
}

/**
 * A new set replaces the old one when a contribution, the theme, the host's props or the place
 * the Markdown is shown changes. Until then `cardFor` returns the same card for the same match.
 */
export interface HostLinkHoverCardSet {
  serverId: string;
  /** The first card whose pattern matches `href`, or `null` to keep the tooltip. */
  cardFor(href: string): HostLinkHoverCard | null;
}

/** One host's link hover cards, for the Markdown below that belongs to that host. */
export const HostLinkHoverCardsContext = createContext<HostLinkHoverCardSet | null>(null);
