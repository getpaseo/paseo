import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { routePageMessage } from "./messages";
import { PageOutbox } from "./outbox";
import type { HtmlFrameHandle, HtmlFrameProps } from "./types";
import { useHtmlFrameState } from "./use-html-frame-state";

// `allow-scripts` alone: an opaque origin, so the page cannot reach Paseo's DOM, cookies or
// storage, and none of popups, forms, downloads or top navigation. Same token set as
// file-panels/html-preview.web.tsx and the Mermaid runtime.
const SANDBOX = "allow-scripts";

// An iframe that navigates itself fires `load` without our bootstrap token (if it navigated
// synchronously before load) or fires `load` a second time (after initial load). Either way, the
// frame is replaced with an empty page instead of showing wherever it went.
const BLANK_DOCUMENT = "<!doctype html><title></title>";
const READY_TOKEN_GRACE_MS = 50;

export const HtmlFrame = forwardRef<HtmlFrameHandle, HtmlFrameProps>(
  function HtmlFrame(props, ref) {
    const { t } = useTranslation();
    const { document, token, sizing, handleRouted, callbacks } = useHtmlFrameState(props, "web");
    const iframe = useRef<HTMLIFrameElement | null>(null);
    const [navigated, setNavigated] = useState<string | null>(null);
    const loads = useRef(0);
    const verified = useRef(false);
    const unverifiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const active = props.active !== false;
    const lastHeight = useRef(sizing.height);
    if (active && sizing.height !== null) lastHeight.current = sizing.height;

    const refused = navigated === document;
    const refusedRef = useRef(refused);
    refusedRef.current = refused;

    const outbox = useRef<PageOutbox | null>(null);
    if (outbox.current === null) {
      outbox.current = new PageOutbox(
        (text) => iframe.current?.contentWindow?.postMessage(JSON.parse(text), "*"),
        (message) =>
          callbacks.current.onError?.({
            type: "message",
            direction: "outbound",
            message,
          }),
      );
    }
    useImperativeHandle(
      ref,
      () => ({
        postMessage: (message) => {
          if (refusedRef.current) return;
          outbox.current?.post(message);
        },
      }),
      [],
    );

    const clearUnverifiedTimer = useCallback(() => {
      if (unverifiedTimer.current !== null) {
        clearTimeout(unverifiedTimer.current);
        unverifiedTimer.current = null;
      }
    }, []);

    const refuseNavigation = useCallback(() => {
      if (refusedRef.current) return;
      refusedRef.current = true;
      clearUnverifiedTimer();
      outbox.current?.reset(true);
      setNavigated(document);
      callbacks.current.onError?.({
        type: "navigation",
        message: "The page tried to navigate and was stopped",
      });
    }, [clearUnverifiedTimer, document, callbacks]);

    const handleReadyToken = useCallback(
      (receivedToken: string) => {
        if (refusedRef.current || verified.current || loads.current > 1) return;
        if (receivedToken !== token) return;
        verified.current = true;
        clearUnverifiedTimer();
        outbox.current?.loaded();
        callbacks.current.onLoad?.();
      },
      [clearUnverifiedTimer, token, callbacks],
    );

    useEffect(() => {
      loads.current = 0;
      verified.current = false;
      clearUnverifiedTimer();
      outbox.current?.reset();
      return clearUnverifiedTimer;
    }, [document, active, clearUnverifiedTimer]);

    useEffect(() => {
      if (!active || refused) return;
      function receive(event: MessageEvent): void {
        if (refusedRef.current) return;
        if (event.source === null || event.source !== iframe.current?.contentWindow) return;
        handleRouted(routePageMessage(event.data), handleReadyToken);
      }
      window.addEventListener("message", receive);
      return () => window.removeEventListener("message", receive);
    }, [active, refused, handleRouted, handleReadyToken]);

    const onLoad = useCallback(() => {
      if (refusedRef.current) return;
      loads.current += 1;
      if (loads.current > 1) {
        refuseNavigation();
        return;
      }
      if (verified.current) return;
      clearUnverifiedTimer();
      unverifiedTimer.current = setTimeout(() => {
        unverifiedTimer.current = null;
        if (!verified.current && !refusedRef.current) {
          refuseNavigation();
        }
      }, READY_TOKEN_GRACE_MS);
    }, [clearUnverifiedTimer, refuseNavigation]);

    const style = useMemo(
      () => ({
        display: "block",
        border: 0,
        width: "100%",
        colorScheme: "normal",
        background: "transparent",
        ...(sizing.fill
          ? { flex: 1, minHeight: 0, height: "100%" }
          : { height: sizing.height ?? 0 }),
      }),
      [sizing.fill, sizing.height],
    );

    const placeholderHeight = lastHeight.current ?? 0;
    const placeholderStyle = useMemo(
      () => (sizing.fill ? { flex: 1 } : { height: placeholderHeight }),
      [sizing.fill, placeholderHeight],
    );

    if (!active) {
      return <div data-testid={props.testID} style={placeholderStyle} />;
    }
    return (
      // Keyed by document so a changed page loads in a fresh frame (see html-preview.web.tsx).
      // srcdoc inherits CSP, so a proxy-added CSP header blocks plugin frames.
      <iframe
        key={`${document}${refused ? "#blank" : ""}`}
        ref={iframe}
        data-testid={props.testID}
        title={t("panels.file.filePanels.builtin.html")}
        srcDoc={refused ? BLANK_DOCUMENT : document}
        sandbox={SANDBOX}
        referrerPolicy="no-referrer"
        scrolling={sizing.scrollEnabled ? "yes" : "no"}
        onLoad={refused ? undefined : onLoad}
        style={style}
      />
    );
  },
);
