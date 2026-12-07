import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HtmlFramePlatform } from "./bootstrap";
import { buildHtmlFrameDocument } from "./document";
import type { Routed } from "./messages";
import { resolveSizing } from "./sizing";
import type { HtmlFrameProps } from "./types";

// The page can report any height; keep the number sane before it reaches layout.
const MAX_REPORTED_HEIGHT = 100_000;
// Cap page-reported errors on the host side too so a forged envelope cannot flood onError.
const MAX_PAGE_ERRORS = 20;

function createBootstrapToken(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  return `${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`;
}

/** Everything the web and native frames share: the document, sizing, and message callbacks. */
export function useHtmlFrameState(props: HtmlFrameProps, platform: HtmlFramePlatform) {
  const { html, csp, autoHeight, height, fill, scrollEnabled } = props;
  const [measuredState, setMeasuredState] = useState<{
    sourceKey: string;
    height: number;
  } | null>(null);

  const callbacks = useRef(props);
  callbacks.current = props;

  // `csp` is usually a fresh object each render; its content decides when the document rebuilds.
  const cspKey = JSON.stringify(csp ?? null);
  const sourceKey = `${html}\0${cspKey}`;
  const built = useMemo(() => {
    const token = createBootstrapToken();
    const result = buildHtmlFrameDocument({
      html,
      csp: JSON.parse(cspKey) ?? undefined,
      platform,
      token,
    });
    return { ...result, token };
  }, [html, cspKey, platform]);

  const pageErrorsRef = useRef<{ document: string; count: number }>({
    document: built.document,
    count: 0,
  });
  if (pageErrorsRef.current.document !== built.document) {
    pageErrorsRef.current = { document: built.document, count: 0 };
  }

  const sourceKeyRef = useRef(sourceKey);
  sourceKeyRef.current = sourceKey;

  useEffect(() => {
    for (const item of built.dropped) {
      callbacks.current.onError?.({
        type: "csp",
        list: item.list,
        ...(item.entry !== undefined ? { entry: item.entry } : {}),
        message: item.message,
      });
    }
  }, [built]);

  const handleRouted = useCallback((routed: Routed, onReadyToken?: (token: string) => void) => {
    if (routed.kind === "dropped") {
      callbacks.current.onError?.({
        type: "message",
        direction: "inbound",
        message: routed.reason,
      });
      return;
    }
    if (routed.kind === "page") {
      callbacks.current.onMessage?.(routed.value);
      return;
    }
    if (routed.message.type === "ready") {
      onReadyToken?.(routed.message.token);
      return;
    }
    if (routed.message.type === "error") {
      if (pageErrorsRef.current.count >= MAX_PAGE_ERRORS) return;
      pageErrorsRef.current.count += 1;
      callbacks.current.onError?.({
        type: "script",
        message: routed.message.message,
      });
      return;
    }
    const reported = Math.min(routed.message.height, MAX_REPORTED_HEIGHT);
    setMeasuredState({ sourceKey: sourceKeyRef.current, height: reported });
    callbacks.current.onContentHeight?.({ height: reported });
  }, []);

  const measured = measuredState?.sourceKey === sourceKey ? measuredState.height : null;

  const sizing = useMemo(
    () => resolveSizing({ autoHeight, height, fill, scrollEnabled }, measured),
    [autoHeight, height, fill, scrollEnabled, measured],
  );

  return {
    document: built.document,
    token: built.token,
    sizing,
    handleRouted,
    callbacks,
  };
}
