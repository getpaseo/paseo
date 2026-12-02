import { useCallback, useMemo, useReducer, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ChevronDown, ChevronUp } from "lucide-react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { withPreviewCsp } from "./html-preview-csp";
import { useHtmlPreviewNavigationGuard } from "./html-preview-navigation";
import {
  type HtmlPreviewStatus,
  initialHtmlPreviewStatus,
  nextHtmlPreviewStatus,
  problemFromMessage,
  REPORT_PROBLEMS_SCRIPT,
} from "./html-preview-status";
import { FilePanelLoading } from "./loading";
import type {
  WebViewErrorEvent,
  WebViewRenderProcessGoneEvent,
} from "react-native-webview/lib/WebViewTypes";

// A preview is a viewer, not a browser. Only the document Paseo hands the WebView
// loads; navigations the page attempts afterwards are refused, so a link, a
// `location.href` assignment, or a meta refresh cannot pull a remote page into the
// pane or leak the file through a URL. Storage and cache stay off so a page leaves
// nothing behind between opens.
//
// This guard is not absolute, and SECURITY.md says so rather than implying
// otherwise: the decision runs in app JS, and Android's WebView allows a
// navigation whose decision doesn't return in time. A stalled JS thread is
// therefore a window, which is why the CSP does the load-bearing work and this
// guard narrows what's left.
//
// `originWhitelist: ["*"]` is what makes that guarantee hold. react-native-webview
// checks the whitelist *before* calling onShouldStartLoadWithRequest and hands
// anything that fails it to `Linking.openURL` — so a narrow whitelist would route
// custom schemes straight to the system browser without this guard ever seeing
// them. Matching everything forces every scheme through the callback below.
const ORIGIN_WHITELIST = ["*"];

// Pinning the base URL is what makes the guard below sound. Android loads
// `source={{ html }}` through `loadDataWithBaseURL`, and a programmatic load is not
// reliably reported to onShouldStartLoadWithRequest — so the latch may still be
// unset when the page makes its first move. Naming an inert base means the only
// URLs that can pass as "initial" are inert ones. `data:text/html` must NOT be
// allowed here: a page could navigate itself to a data document of its own, which
// would arrive with no injected policy and a clean slate to egress from.
const BASE_URL = "about:blank";

const ThemedAlertTriangle = withUnistyles(AlertTriangle);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronUp = withUnistyles(ChevronUp);
const warningIconMapping = (theme: Theme) => ({ color: theme.colors.palette.amber[500] });
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export function FileHtmlPreview({ html, testID }: { html: string; testID?: string }) {
  const document = useMemo(() => withPreviewCsp(html), [html]);
  const source = useMemo(() => ({ html: document, baseUrl: BASE_URL }), [document]);
  const allowOnlyInitialDocument = useHtmlPreviewNavigationGuard(document);
  // A new document starts over: its own loading state, its own problems.
  const [status, dispatch] = useReducer(nextHtmlPreviewStatus, initialHtmlPreviewStatus);
  const [shownDocument, setShownDocument] = useState(document);
  if (shownDocument !== document) {
    setShownDocument(document);
    dispatch({ type: "reload" });
  }

  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    const problem = problemFromMessage(event.nativeEvent.data);
    if (problem !== null) dispatch({ type: "problem", message: problem });
  }, []);
  const handleLoadEnd = useCallback(() => dispatch({ type: "loadEnd" }), []);
  const handleError = useCallback(
    (event: WebViewErrorEvent) =>
      dispatch({ type: "loadError", description: event.nativeEvent.description }),
    [],
  );
  const handleRenderProcessGone = useCallback(
    (event: WebViewRenderProcessGoneEvent) =>
      dispatch({ type: "renderProcessGone", didCrash: event.nativeEvent.didCrash }),
    [],
  );
  const handleReload = useCallback(() => dispatch({ type: "reload" }), []);

  return (
    <View style={styles.container}>
      {status.phase === "stopped" || status.phase === "failed" ? null : (
        <WebView
          key={status.generation}
          testID={testID}
          style={styles.webview}
          source={source}
          originWhitelist={ORIGIN_WHITELIST}
          onShouldStartLoadWithRequest={allowOnlyInitialDocument}
          setSupportMultipleWindows={false}
          javaScriptCanOpenWindowsAutomatically={false}
          domStorageEnabled={false}
          thirdPartyCookiesEnabled={false}
          cacheEnabled={false}
          incognito
          injectedJavaScriptBeforeContentLoaded={REPORT_PROBLEMS_SCRIPT}
          onMessage={handleMessage}
          onLoadEnd={handleLoadEnd}
          onError={handleError}
          onRenderProcessGone={handleRenderProcessGone}
        />
      )}
      {status.phase === "loading" ? <FilePanelLoading /> : null}
      {status.phase === "stopped" || status.phase === "failed" ? (
        <PreviewStopped status={status} onReload={handleReload} />
      ) : null}
      {status.problems.length > 0 && status.phase !== "stopped" && status.phase !== "failed" ? (
        <PreviewProblems status={status} />
      ) : null}
    </View>
  );
}

function PreviewStopped({ status, onReload }: { status: HtmlPreviewStatus; onReload(): void }) {
  const { t } = useTranslation();
  let reason = status.failure ?? "";
  if (status.phase === "stopped") {
    reason = status.crashed
      ? t("panels.file.htmlPreview.crashed")
      : t("panels.file.htmlPreview.ended");
  }
  return (
    <View style={styles.stopped} testID="file-html-preview-stopped" accessibilityRole="alert">
      <ThemedAlertTriangle size={ICON_SIZE.md} uniProps={warningIconMapping} />
      <Text style={styles.stoppedTitle}>
        {status.phase === "stopped"
          ? t("panels.file.htmlPreview.stopped")
          : t("panels.file.htmlPreview.failed")}
      </Text>
      {reason ? <Text style={styles.stoppedReason}>{reason}</Text> : null}
      <Button variant="outline" onPress={onReload}>
        {t("panels.file.htmlPreview.reload")}
      </Button>
    </View>
  );
}

function PreviewProblems({ status }: { status: HtmlPreviewStatus }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((value) => !value), []);
  const accessibilityState = useMemo(() => ({ expanded: open }), [open]);
  const count = status.problems.length + status.droppedProblems;
  const Chevron = open ? ThemedChevronDown : ThemedChevronUp;
  return (
    <View style={styles.problems} testID="file-html-preview-problems">
      <PressHighlight
        style={styles.problemsHeader}
        onPress={toggle}
        accessibilityRole="button"
        accessibilityState={accessibilityState}
      >
        <ThemedAlertTriangle size={ICON_SIZE.sm} uniProps={warningIconMapping} />
        <Text style={styles.problemsTitle}>{t("panels.file.htmlPreview.problems", { count })}</Text>
        {open ? null : (
          <Text style={styles.problemsFirst} numberOfLines={1}>
            {status.problems[0]?.text}
          </Text>
        )}
        <Chevron size={ICON_SIZE.sm} uniProps={mutedIconMapping} />
      </PressHighlight>
      {open ? (
        <ScrollView style={styles.problemsList}>
          {status.problems.map((problem) => (
            <Text key={problem.id} style={styles.problem} selectable>
              {problem.text}
            </Text>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
  },
  webview: {
    flex: 1,
    backgroundColor: "white",
  },
  stopped: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    padding: theme.spacing[4],
    backgroundColor: theme.colors.surface0,
  },
  stoppedTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: "600",
  },
  stoppedReason: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  problems: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    borderTopWidth: 1,
    borderTopColor: theme.colors.palette.amber[500],
    backgroundColor: theme.colors.surface1,
  },
  problemsHeader: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
  problemsTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: "600",
  },
  problemsFirst: {
    flex: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  problemsList: {
    maxHeight: 200,
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
  },
  problem: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fontFamily.mono,
    paddingVertical: theme.spacing[1],
  },
}));
