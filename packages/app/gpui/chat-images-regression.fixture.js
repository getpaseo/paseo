/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import React, { useCallback, useMemo, useState } from "react";
import { I18nextProvider } from "react-i18next";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import { EnrichedMarkdownText } from "react-native-enriched-markdown";
import {
  ActionRegistryProvider,
  createActionRegistry,
  createActionScopeStore,
} from "../src/actions";
import { AttachmentLightbox } from "../src/components/attachment-lightbox";
import { AttachmentLeadView } from "../src/components/compact-attachments/lead";
import { i18n } from "../src/i18n/i18next";
import {
  createKeybindingRegistry,
  KeybindingRegistryProvider,
  KeyboardRoot,
} from "../src/keyboard";
import { useKeyboardShortcuts } from "../src/keyboard/use-shortcuts";
import { WindowLayoutProvider } from "../src/window-layout";
import { UnistylesProvider } from "./adapters/unistyles";
import { RED_WITH_BLUE_STRIPE_PNG_DATA_URI } from "./markdown-image-fixtures";

// Pin dark theme so any hardcoded light placeholder fill (#F1F5F9) stands out against surface0.
UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme("dark");

const CHAT_IMAGE_MARKDOWN = `![Wide screenshot](${RED_WITH_BLUE_STRIPE_PNG_DATA_URI})`;

const THUMB_LEAD = {
  type: "image",
  metadata: {
    id: "thumb-1",
    mimeType: "image/png",
    storageType: "native-file",
    storageKey: RED_WITH_BLUE_STRIPE_PNG_DATA_URI,
    fileName: "thumb.png",
    byteSize: 182,
    createdAt: 1,
  },
};

const MARKDOWN_STYLE = {
  image: { marginTop: 0, marginBottom: 0, height: 240, resizeMode: "contain", borderRadius: 8 },
  inlineImage: { size: 17 },
  paragraph: {
    fontSize: 14,
    lineHeight: 20,
    color: "#e2e8f0",
    marginTop: 0,
    marginBottom: 8,
  },
};

class SceneErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { errorMessage: "none" };
  }

  static getDerivedStateFromError(error) {
    return { errorMessage: error instanceof Error ? error.message : String(error) };
  }

  render() {
    if (this.state.errorMessage !== "none") {
      return React.createElement(
        View,
        { style: styles.root },
        React.createElement(Text, { testID: "scene-error" }, this.state.errorMessage),
      );
    }
    return this.props.children;
  }
}

const NOOP = () => {};
const NEVER_CLAIM = () => false;

function ChatImagesRegression() {
  useKeyboardShortcuts({
    enabled: true,
    isMobile: false,
    badgeModifierKey: null,
    claimKeyDown: NEVER_CLAIM,
    keyUp: NOOP,
    blur: NOOP,
    handled: NOOP,
  });
  const [lightboxSource, setLightboxSource] = useState(null);
  const [pressedUrl, setPressedUrl] = useState("none");

  const handleImagePress = useCallback((event) => {
    const uri = event?.url;
    if (typeof uri !== "string" || uri.length === 0) return;
    setPressedUrl(uri);
    setLightboxSource({ type: "uri", uri });
  }, []);

  const handleOpenBroken = useCallback(() => {
    setLightboxSource({ type: "uri", uri: "file:///nonexistent-paseo-gpui-test.png" });
  }, []);

  const handleClose = useCallback(() => {
    setLightboxSource(null);
  }, []);

  const statusText = useMemo(() => (lightboxSource ? "open" : "closed"), [lightboxSource]);

  return (
    <View testID="chat-images-scene" style={styles.root}>
      <Text testID="scene-error" style={styles.meta}>
        none
      </Text>
      <Text testID="lightbox-status" style={styles.meta}>
        {statusText}
      </Text>
      <Text testID="pressed-image-url" style={styles.meta}>
        {pressedUrl}
      </Text>
      <View style={styles.controlsRow}>
        <View testID="attachment-thumb" style={styles.thumbRow}>
          <AttachmentLeadView lead={THUMB_LEAD} size={48} radius={12} />
        </View>
        <Pressable testID="open-broken-image" onPress={handleOpenBroken} style={styles.brokenBtn}>
          <Text style={styles.meta}>Open broken image</Text>
        </Pressable>
      </View>
      <View testID="chat-image-column" style={styles.column}>
        <EnrichedMarkdownText
          testID="chat-markdown-image"
          flavor="github"
          markdown={CHAT_IMAGE_MARKDOWN}
          markdownStyle={MARKDOWN_STYLE}
          onImagePress={handleImagePress}
          allowTrailingMargin={false}
        />
      </View>
      <AttachmentLightbox source={lightboxSource} onClose={handleClose} />
    </View>
  );
}

function SceneShell({ children }) {
  return (
    <I18nextProvider i18n={i18n}>
      <SafeAreaProvider>
        <WindowLayoutProvider>
          <SceneErrorBoundary>{children}</SceneErrorBoundary>
        </WindowLayoutProvider>
      </SafeAreaProvider>
    </I18nextProvider>
  );
}

function ChatImagesRoot() {
  const [registries] = useState(() => {
    const scopes = createActionScopeStore();
    const actions = createActionRegistry({ scopes });
    const keybindings = createKeybindingRegistry({ actions, scopes });
    return { actions, scopes, keybindings };
  });

  return (
    <UnistylesProvider>
      <KeyboardRoot>
        <ActionRegistryProvider actions={registries.actions} scopes={registries.scopes}>
          <KeybindingRegistryProvider keybindings={registries.keybindings}>
            <SceneShell>
              <ChatImagesRegression />
            </SceneShell>
          </KeybindingRegistryProvider>
        </ActionRegistryProvider>
      </KeyboardRoot>
    </UnistylesProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    padding: 24,
    gap: 8,
    backgroundColor: theme.colors.surface0,
  },
  meta: {
    fontSize: 12,
    color: theme.colors.foregroundMuted,
  },
  column: {
    width: 600,
    backgroundColor: theme.colors.surface0,
  },
  controlsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  thumbRow: {
    width: 48,
    height: 48,
    backgroundColor: theme.colors.surface0,
  },
  brokenBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: theme.colors.surface2,
    borderRadius: 6,
  },
}));

AppRegistry.registerComponent("Paseo", () => ChatImagesRoot);
