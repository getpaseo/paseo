/* eslint-disable iframe-missing-sandbox -- a browser pane embeds pages on purpose; the
   sandbox below keeps both allow-scripts and allow-same-origin because an opaque origin
   would break local editors (no localStorage, and their own server sends no CORS headers). */
import { createElement, useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { getIsElectron } from "@/constants/platform";
import { useBrowserStore } from "@/desktop/browser/store";

interface BrowserPaneProps {
  browserId: string;
  serverId: string;
  workspaceId: string;
  cwd: string | null;
  isInteractive?: boolean;
  onFocusPane?: () => void;
}

const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)([:/]|$)/;
const LOCAL_PROBE_TIMEOUT_MS = 2000;

/**
 * Web build of the browser pane.
 *
 * The packaged desktop app ships this web bundle rather than the .electron one, so a
 * browser tab used to be a dead end here ("browser is desktop only") — for every tab,
 * not just the ones this fork adds. Inside Electron we can still show the page with a
 * plain iframe, which is what makes in-app tabs (and the Workflow editor) usable. A real
 * web deployment keeps the unavailable notice: embedding arbitrary remote pages from the
 * browser app is a different security story than this white-label desktop build.
 */
export function BrowserPane({ browserId }: BrowserPaneProps) {
  const { t } = useTranslation();
  const { theme } = useUnistyles();
  const titleStyle = useMemo(
    () => [styles.title, { color: theme.colors.foreground }],
    [theme.colors.foreground],
  );
  const subtitleStyle = useMemo(
    () => [styles.subtitle, { color: theme.colors.foregroundMuted }],
    [theme.colors.foregroundMuted],
  );

  const isDesktopWeb = getIsElectron();
  const url = useBrowserStore((state) => state.browsersById[browserId]?.url ?? null);
  const isLocalOrigin = url !== null && LOCAL_ORIGIN.test(url);

  // A local service (the workflow editor, say) may simply not be running. Loading it into
  // an iframe would show a blank pane with no explanation, so probe it first. The server
  // sends no CORS headers, which is fine: a no-cors request cannot read the response but
  // still tells us whether anything answered.
  const [localReachable, setLocalReachable] = useState<boolean | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  useEffect(() => {
    if (!isDesktopWeb || !isLocalOrigin || !url) {
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOCAL_PROBE_TIMEOUT_MS);
    const probe = async () => {
      try {
        await fetch(url, { mode: "no-cors", signal: controller.signal, cache: "no-store" });
        if (!cancelled) setLocalReachable(true);
      } catch {
        if (!cancelled) setLocalReachable(false);
      }
    };
    setLocalReachable(null);
    void probe();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [isDesktopWeb, isLocalOrigin, url, retryNonce]);

  const handleRetry = useCallback(() => setRetryNonce((value) => value + 1), []);
  const showUnreachable = isLocalOrigin && localReachable === false;
  const ready = isDesktopWeb && url !== null && (!isLocalOrigin || localReachable === true);

  const iframe = useMemo(() => {
    if (!ready || url === null) {
      return null;
    }
    return createElement("iframe", {
      src: url,
      title: url,
      // A browser pane is meant to run pages, but it is still a frame inside the app:
      // keep it unable to reach the host document, and give it no referrer.
      sandbox:
        "allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads",
      referrerPolicy: "no-referrer",
      style: {
        border: "0",
        width: "100%",
        height: "100%",
        backgroundColor: theme.colors.background,
      },
    });
  }, [ready, url, theme.colors.background]);

  if (showUnreachable) {
    return (
      <View style={styles.container}>
        <Text style={titleStyle}>本地服务没有响应</Text>
        <Text style={subtitleStyle}>{url}</Text>
        <Text style={subtitleStyle}>
          如果这是 workflow 编辑器，先在 pi 里开一个会话（或执行 /workflow），服务起来后再重试。
        </Text>
        <Button variant="outline" size="sm" onPress={handleRetry} style={styles.retryButton}>
          重试
        </Button>
      </View>
    );
  }

  if (iframe) {
    return <View style={styles.iframeContainer}>{iframe}</View>;
  }

  return (
    <View style={styles.container}>
      <Text style={titleStyle}>{t("workspace.browser.unavailable.title")}</Text>
      <Text style={subtitleStyle}>{t("workspace.browser.unavailable.subtitle")}</Text>
      <Text style={subtitleStyle}>{t("workspace.browser.session", { browserId })}</Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[6],
    backgroundColor: theme.colors.background,
  },
  iframeContainer: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  title: {
    fontSize: theme.fontSize.base,
    fontWeight: "600",
    textAlign: "center",
  },
  subtitle: {
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  retryButton: {
    marginTop: theme.spacing[2],
  },
}));
