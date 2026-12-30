import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { LinkHoverEvent } from "react-native-enriched-markdown";
import { useFileLink, type AssistantFileLinkSource } from "@/assistant-file-links";
import { Tooltip, TooltipContent } from "@/components/ui/tooltip";
import { useStableEvent } from "@/hooks/use-stable-event";
import { hasLinkTooltipContent, LinkTooltipBody, resolveLinkTooltip } from "../link-tooltip";
import type { LinkHoverHandlers, LinkHoverProps, LinkHoverSubject } from "./types";

export type { LinkHoverHandlers, LinkHoverProps, LinkHoverSubject };

interface HoveredLinkSession {
  key: number;
  subject: LinkHoverSubject;
  event: LinkHoverEvent;
  open: boolean;
}

type OwnerToken = object;

const TOOLTIP_DELAY_MS = 400;

const LinkHoverContext = createContext<((owner: OwnerToken, event: LinkHoverEvent) => void) | null>(
  null,
);

function TooltipSurface({
  event,
  open,
  rawDestination,
  forgeUrl,
  tooltipPath,
}: {
  event: LinkHoverEvent;
  open: boolean;
  rawDestination: string;
  forgeUrl: string | null;
  tooltipPath: string | null;
}) {
  const tooltipState = useMemo(
    () =>
      resolveLinkTooltip({
        forgeUrl,
        tooltipPath,
        rawDestination: forgeUrl ?? rawDestination,
        rawTitle: event.title || undefined,
        visibleText: event.text || null,
      }),
    [event.text, event.title, forgeUrl, rawDestination, tooltipPath],
  );
  const anchorRect = useMemo(
    () => ({ x: event.x, y: event.y, width: event.width, height: event.height }),
    [event.height, event.width, event.x, event.y],
  );
  if (!hasLinkTooltipContent(tooltipState)) {
    return null;
  }
  return (
    <Tooltip open={open} anchorRect={anchorRect}>
      <TooltipContent side="top" align="start" maxWidth={520} testID="markdown-link-tooltip">
        <LinkTooltipBody title={tooltipState.title} destination={tooltipState.destination} />
      </TooltipContent>
    </Tooltip>
  );
}

function SourceLinkTooltip({
  event,
  open,
  source,
}: {
  event: LinkHoverEvent;
  open: boolean;
  source: AssistantFileLinkSource;
}) {
  const { tooltipPath, onHoverIn } = useFileLink(source);
  useEffect(() => {
    onHoverIn();
  }, [onHoverIn, source]);
  return (
    <TooltipSurface
      event={event}
      open={open}
      rawDestination={event.url}
      forgeUrl={null}
      tooltipPath={tooltipPath}
    />
  );
}

function HoveredLinkTooltip({ session }: { session: HoveredLinkSession }) {
  if (session.subject.kind === "forge") {
    return (
      <TooltipSurface
        event={session.event}
        open={session.open}
        rawDestination={session.subject.url}
        forgeUrl={session.subject.url}
        tooltipPath={null}
      />
    );
  }
  if (session.subject.kind === "web") {
    return (
      <TooltipSurface
        event={session.event}
        open={session.open}
        rawDestination={session.subject.url}
        forgeUrl={null}
        tooltipPath={null}
      />
    );
  }
  return (
    <SourceLinkTooltip event={session.event} open={session.open} source={session.subject.source} />
  );
}

/** Shows destination URL and workspace file-path tooltips for hovered Markdown links on GPUI. */
export function LinkHover({ markdown, describeHover, children }: LinkHoverProps) {
  const [session, setSession] = useState<HoveredLinkSession | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeOwnerRef = useRef<OwnerToken | null>(null);
  const nextKeyRef = useRef(0);
  const prevMarkdownRef = useRef(markdown);

  const clearTimer = useStableEvent(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  });

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (prevMarkdownRef.current === markdown) return;
    prevMarkdownRef.current = markdown;
    activeOwnerRef.current = null;
    clearTimer();
    setSession(null);
  }, [markdown, clearTimer]);

  const handleLinkHover = useStableEvent((owner: OwnerToken, event: LinkHoverEvent) => {
    if (!event.hovered) {
      // A single message split across code fences mounts multiple Markdown views
      // under one LinkHover provider; ignore a deferred leave from the previous view
      // after another view has already taken ownership of the active tooltip session.
      if (activeOwnerRef.current !== owner) {
        return;
      }
      activeOwnerRef.current = null;
      clearTimer();
      setSession(null);
      return;
    }
    clearTimer();
    const subject = describeHover({ url: event.url, sourceType: event.sourceType });
    if (!subject) {
      activeOwnerRef.current = null;
      setSession(null);
      return;
    }
    activeOwnerRef.current = owner;
    const key = ++nextKeyRef.current;
    setSession({ key, subject, event, open: false });
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setSession((current) =>
        current && current.key === key ? { ...current, open: true } : current,
      );
    }, TOOLTIP_DELAY_MS);
  });

  return (
    <LinkHoverContext.Provider value={handleLinkHover}>
      {children}
      {session ? <HoveredLinkTooltip session={session} /> : null}
    </LinkHoverContext.Provider>
  );
}

export function useLinkHover(): LinkHoverHandlers | null {
  const onLinkHover = useContext(LinkHoverContext);
  const ownerRef = useRef<OwnerToken>({});
  return useMemo(
    () =>
      onLinkHover
        ? { onLinkHover: (event: LinkHoverEvent) => onLinkHover(ownerRef.current, event) }
        : null,
    [onLinkHover],
  );
}
