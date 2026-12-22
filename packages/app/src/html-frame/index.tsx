import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import { Platform, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { useHtmlPreviewNavigationGuard } from "@/file-panels/html-preview-navigation";
import { routeNativePageText } from "./messages";
import { PageOutbox } from "./outbox";
import type { HtmlFramePlatform } from "./bootstrap";
import type { HtmlFrameHandle, HtmlFrameProps } from "./types";
import { useHtmlFrameState } from "./use-html-frame-state";

// Same reasoning as file-panels/html-preview.tsx: the whitelist must match every scheme so the
// navigation guard sees each request, and the inert base URL keeps "initial document" meaning only
// inert URLs.
const ORIGIN_WHITELIST = ["*"];
const BASE_URL = "about:blank";
const NATIVE_PLATFORM: HtmlFramePlatform = Platform.OS === "android" ? "android" : "ios";

export const HtmlFrame = forwardRef<HtmlFrameHandle, HtmlFrameProps>(
  function HtmlFrame(props, ref) {
    const state = useHtmlFrameState(props, NATIVE_PLATFORM);
    const { sizing } = state;
    const active = props.active !== false;
    const lastHeight = useRef(sizing.height);
    if (active && sizing.height !== null) lastHeight.current = sizing.height;

    const outbox = useRef<PageOutbox | null>(null);
    const webView = useRef<WebView | null>(null);
    if (outbox.current === null) {
      outbox.current = new PageOutbox(
        (text) => {
          webView.current?.injectJavaScript(
            `window.__paseoHtmlFrameReceive&&window.__paseoHtmlFrameReceive(${JSON.stringify(text)});true;`,
          );
        },
        (message) =>
          state.callbacks.current.onError?.({
            type: "message",
            direction: "outbound",
            message,
          }),
      );
    }
    useImperativeHandle(
      ref,
      () => ({ postMessage: (message) => outbox.current?.post(message) }),
      [],
    );

    const placeholderHeight = lastHeight.current ?? 0;
    const placeholderStyle = useMemo(
      () => (sizing.fill ? fillStyle : { height: placeholderHeight }),
      [sizing.fill, placeholderHeight],
    );

    useEffect(() => {
      outbox.current?.reset();
    }, [state.document, active]);

    if (!active) {
      return <View testID={props.testID} style={placeholderStyle} />;
    }
    return (
      <HtmlFrameWebView
        state={state}
        webView={webView}
        outbox={outbox.current}
        testID={props.testID}
      />
    );
  },
);

function HtmlFrameWebView({
  state,
  webView,
  outbox,
  testID,
}: {
  state: ReturnType<typeof useHtmlFrameState>;
  webView: React.RefObject<WebView | null>;
  outbox: PageOutbox;
  testID?: string;
}) {
  const { document, sizing, handleRouted, callbacks } = state;
  const source = useMemo(() => ({ html: document, baseUrl: BASE_URL }), [document]);
  // One guard per mounted WebView: an `active` toggle remounts it, and that load must pass again.
  const allowOnlyInitialDocument = useHtmlPreviewNavigationGuard(document);

  const onMessage = useCallback(
    (event: WebViewMessageEvent) => handleRouted(routeNativePageText(event.nativeEvent.data)),
    [handleRouted],
  );
  const onLoadStart = useCallback(() => outbox.reset(), [outbox]);
  const onLoadEnd = useCallback(() => {
    outbox.loaded();
    callbacks.current.onLoad?.();
  }, [outbox, callbacks]);
  const onError = useCallback(
    () =>
      callbacks.current.onError?.({
        type: "load",
        message: "The page failed to load",
      }),
    [callbacks],
  );
  // react-native-webview wraps the native view in a `flex: 1` container; sizing an outer View
  // guarantees exact pixel heights inside scrolling lists (LegendList, FlatList, ScrollView).
  const boxStyle = useMemo(
    () => (sizing.fill ? fillStyle : { height: sizing.height ?? 0, overflow: "hidden" as const }),
    [sizing.fill, sizing.height],
  );

  return (
    <View testID={testID} style={boxStyle}>
      <WebView
        ref={webView}
        style={webViewStyle}
        containerStyle={fillStyle}
        source={source}
        originWhitelist={ORIGIN_WHITELIST}
        onShouldStartLoadWithRequest={allowOnlyInitialDocument}
        onMessage={onMessage}
        onLoadStart={onLoadStart}
        onLoadEnd={onLoadEnd}
        onError={onError}
        javaScriptEnabled
        scrollEnabled={sizing.scrollEnabled}
        bounces={false}
        scalesPageToFit={false}
        setBuiltInZoomControls={false}
        setDisplayZoomControls={false}
        textZoom={100}
        automaticallyAdjustContentInsets={false}
        contentInsetAdjustmentBehavior="never"
        overScrollMode="never"
        allowsLinkPreview={false}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction
        allowsFullscreenVideo={false}
        allowFileAccess={false}
        geolocationEnabled={false}
        mixedContentMode="never"
        setSupportMultipleWindows={false}
        javaScriptCanOpenWindowsAutomatically={false}
        domStorageEnabled={false}
        thirdPartyCookiesEnabled={false}
        cacheEnabled={false}
        incognito
      />
    </View>
  );
}

const fillStyle = { flex: 1 } as const;
const webViewStyle = { flex: 1, backgroundColor: "transparent" } as const;
