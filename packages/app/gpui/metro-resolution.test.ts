import { readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, test } from "vitest";
import { transformRelayCrypto } from "../bundler/transform-harness";

const require = createRequire(import.meta.url);
const GPUI_DIR = import.meta.dirname;
const APP_DIR = path.resolve(GPUI_DIR, "..");

interface MetroConfig {
  resolver: {
    sourceExts: string[];
    resolveRequest: (
      context: Record<string, unknown>,
      moduleName: string,
      platform: string | null,
    ) => { type: string; filePath?: string };
  };
}

function createResolutionContext(
  originModulePath: string,
  sourceExts: string[],
  preferNativePlatform: boolean,
  resolverModule: { resolve: (...args: unknown[]) => unknown },
) {
  const fileSystemLookup = (candidatePath: string) => {
    try {
      const stats = statSync(candidatePath);
      if (stats.isFile() || stats.isDirectory()) {
        return {
          exists: true,
          type: stats.isFile() ? "f" : "d",
          realPath: realpathSync(candidatePath),
        };
      }
    } catch {
      // Missing candidate path.
    }
    return { exists: false };
  };

  return {
    allowHaste: false,
    assetExts: new Set(["png", "jpg", "jpeg", "gif", "webp", "svg"]),
    customResolverOptions: {},
    dev: false,
    disableHierarchicalLookup: false,
    doesFileExist: (filePath: string) => fileSystemLookup(filePath).exists,
    extraNodeModules: {},
    fileSystemLookup,
    getPackage: () => null,
    getPackageForModule: () => null,
    mainFields: ["react-native", "browser", "main"],
    nodeModulesPaths: [path.join(GPUI_DIR, "node_modules"), path.join(APP_DIR, "node_modules")],
    originModulePath,
    preferNativePlatform,
    redirectModulePath: (modulePath: string) => modulePath,
    resolveAsset: () => null,
    resolveHasteModule: () => null,
    resolveHastePackage: () => null,
    resolveRequest: resolverModule.resolve,
    sourceExts,
    unstable_conditionNames: ["require", "react-native"],
    unstable_conditionsByPlatform: {},
    unstable_enablePackageExports: false,
    unstable_incrementalResolution: false,
    unstable_logWarning: () => {},
  };
}

function loadAppMetroConfig(webPlatform?: string) {
  const previous = process.env.PASEO_WEB_PLATFORM;
  if (webPlatform === undefined) delete process.env.PASEO_WEB_PLATFORM;
  else process.env.PASEO_WEB_PLATFORM = webPlatform;

  const configPath = path.join(APP_DIR, "metro.config.cjs");
  delete require.cache[configPath];
  try {
    return {
      config: require(configPath) as MetroConfig,
      resolver: require(
        require.resolve("metro-resolver", { paths: [APP_DIR, path.resolve(APP_DIR, "../..")] }),
      ) as { resolve: (...args: unknown[]) => unknown },
    };
  } finally {
    if (previous === undefined) delete process.env.PASEO_WEB_PLATFORM;
    else process.env.PASEO_WEB_PLATFORM = previous;
  }
}

const CASES = [
  {
    label: "highlight engine",
    origin: path.join(APP_DIR, "src/utils/highlight-cache.ts"),
    specifier: "./highlight-engine",
    gpui: path.join(APP_DIR, "src/utils/highlight-engine.gpui.ts"),
    native: path.join(APP_DIR, "src/utils/highlight-engine.native.ts"),
    web: path.join(APP_DIR, "src/utils/highlight-engine.web.ts"),
  },
  {
    label: "audio engine",
    origin: path.join(APP_DIR, "src/audio/index.ts"),
    specifier: "./audio-engine",
    gpui: path.join(APP_DIR, "src/audio/audio-engine.gpui.ts"),
    native: path.join(APP_DIR, "src/audio/audio-engine.native.ts"),
    web: path.join(APP_DIR, "src/audio/audio-engine.web.ts"),
  },
  {
    label: "output mute",
    origin: path.join(APP_DIR, "src/hooks/use-dictation.ts"),
    specifier: "../audio/output-mute",
    gpui: path.join(APP_DIR, "src/audio/output-mute.gpui.ts"),
    native: path.join(APP_DIR, "src/audio/output-mute.ts"),
    web: path.join(APP_DIR, "src/audio/output-mute.ts"),
    electron: path.join(APP_DIR, "src/audio/output-mute.electron.ts"),
  },
  {
    label: "OS notifications",
    origin: path.join(APP_DIR, "src/contexts/session-context.tsx"),
    specifier: "../utils/os-notifications",
    gpui: path.join(APP_DIR, "src/utils/os-notifications.gpui.ts"),
    native: path.join(APP_DIR, "src/utils/os-notifications.ts"),
    web: path.join(APP_DIR, "src/utils/os-notifications.ts"),
  },
  {
    label: "notification open source",
    origin: path.join(APP_DIR, "src/notification-open/react/index.tsx"),
    specifier: "../source",
    gpui: path.join(APP_DIR, "src/notification-open/source.gpui.ts"),
    native: path.join(APP_DIR, "src/notification-open/source.native.ts"),
    web: path.join(APP_DIR, "src/notification-open/source.web.ts"),
    electron: path.join(APP_DIR, "src/notification-open/source.electron.ts"),
  },
  {
    label: "mermaid fence host",
    origin: path.join(APP_DIR, "src/components/markdown/fence/mermaid/index.tsx"),
    specifier: "./host",
    gpui: path.join(APP_DIR, "src/components/markdown/fence/mermaid/host.gpui.tsx"),
    native: path.join(APP_DIR, "src/components/markdown/fence/mermaid/host.native.tsx"),
    web: path.join(APP_DIR, "src/components/markdown/fence/mermaid/host.web.tsx"),
  },
  {
    label: "html preview",
    origin: path.join(APP_DIR, "src/file-panels/builtin.tsx"),
    specifier: "./html-preview",
    gpui: path.join(APP_DIR, "src/file-panels/html-preview.gpui.tsx"),
    native: path.join(APP_DIR, "src/file-panels/html-preview.tsx"),
    web: path.join(APP_DIR, "src/file-panels/html-preview.web.tsx"),
  },
  {
    label: "document frame",
    origin: path.join(APP_DIR, "src/plugins/react-native/ui.ts"),
    specifier: "@/file-panels/document-frame",
    gpui: path.join(APP_DIR, "src/file-panels/document-frame/index.gpui.tsx"),
    native: path.join(APP_DIR, "src/file-panels/document-frame/index.tsx"),
    web: path.join(APP_DIR, "src/file-panels/document-frame/index.web.tsx"),
  },
  {
    label: "html frame",
    origin: path.join(APP_DIR, "src/plugins/react-native/ui.ts"),
    specifier: "@/html-frame",
    gpui: path.join(APP_DIR, "src/html-frame/index.gpui.tsx"),
    native: path.join(APP_DIR, "src/html-frame/index.tsx"),
    web: path.join(APP_DIR, "src/html-frame/index.web.tsx"),
  },
  {
    label: "press feedback",
    origin: path.join(APP_DIR, "modules/paseo-press-feedback/src/ui/index.tsx"),
    specifier: "./feedback",
    gpui: path.join(APP_DIR, "modules/paseo-press-feedback/src/ui/feedback.gpui.tsx"),
    native: path.join(APP_DIR, "modules/paseo-press-feedback/src/ui/feedback.native.tsx"),
    web: path.join(APP_DIR, "modules/paseo-press-feedback/src/ui/feedback.tsx"),
  },
  {
    label: "switch cover surface",
    origin: path.join(APP_DIR, "src/mobile-panels/switch-cover.tsx"),
    specifier: "./switch-cover-surface",
    gpui: path.join(APP_DIR, "src/mobile-panels/switch-cover-surface.gpui.tsx"),
    native: path.join(APP_DIR, "src/mobile-panels/switch-cover-surface.native.tsx"),
    web: path.join(APP_DIR, "src/mobile-panels/switch-cover-surface.tsx"),
  },
  {
    label: "pointer capabilities",
    origin: path.join(APP_DIR, "src/components/ui/control-sizing.ts"),
    specifier: "@/hooks/pointer-capabilities",
    gpui: path.join(APP_DIR, "src/hooks/pointer-capabilities.gpui.ts"),
    native: path.join(APP_DIR, "src/hooks/pointer-capabilities.ts"),
    web: path.join(APP_DIR, "src/hooks/pointer-capabilities.ts"),
  },
  {
    label: "keyboard presence",
    origin: path.join(APP_DIR, "src/keyboard/availability.ts"),
    specifier: "./internal/presence",
    gpui: path.join(APP_DIR, "src/keyboard/internal/presence.gpui.ts"),
    native: path.join(APP_DIR, "src/keyboard/internal/presence.ts"),
    web: path.join(APP_DIR, "src/keyboard/internal/presence.web.ts"),
  },
  {
    label: "keyboard conventions",
    origin: path.join(APP_DIR, "src/keyboard/index.ts"),
    specifier: "./internal/conventions",
    gpui: path.join(APP_DIR, "src/keyboard/internal/conventions.gpui.ts"),
    native: path.join(APP_DIR, "src/keyboard/internal/conventions.ts"),
    web: path.join(APP_DIR, "src/keyboard/internal/conventions.web.ts"),
  },
  {
    label: "focused text input",
    origin: path.join(APP_DIR, "src/keyboard/index.ts"),
    specifier: "./internal/focused-text-input",
    gpui: path.join(APP_DIR, "src/keyboard/internal/focused-text-input.gpui.ts"),
    native: path.join(APP_DIR, "src/keyboard/internal/focused-text-input.ts"),
    web: path.join(APP_DIR, "src/keyboard/internal/focused-text-input.web.ts"),
  },
  {
    label: "shortcut platform",
    origin: path.join(APP_DIR, "src/components/ui/shortcut.tsx"),
    specifier: "@/utils/shortcut-platform",
    gpui: path.join(APP_DIR, "src/utils/shortcut-platform.gpui.ts"),
    native: path.join(APP_DIR, "src/utils/shortcut-platform.ts"),
    web: path.join(APP_DIR, "src/utils/shortcut-platform.ts"),
  },
  {
    label: "resource budget",
    origin: path.join(APP_DIR, "src/hooks/use-settings/storage.ts"),
    specifier: "@/constants/resource-budget",
    gpui: path.join(APP_DIR, "src/constants/resource-budget.gpui.ts"),
    native: path.join(APP_DIR, "src/constants/resource-budget.ts"),
    web: path.join(APP_DIR, "src/constants/resource-budget.ts"),
  },
  {
    label: "presentation",
    origin: path.join(APP_DIR, "src/command-center/command-center.tsx"),
    specifier: "@/constants/presentation",
    gpui: path.join(APP_DIR, "src/constants/presentation.gpui.ts"),
    native: path.join(APP_DIR, "src/constants/presentation.ts"),
    web: path.join(APP_DIR, "src/constants/presentation.ts"),
  },
  {
    label: "touch timing",
    origin: path.join(APP_DIR, "src/composer/input/input.tsx"),
    specifier: "@/constants/touch-timing",
    gpui: path.join(APP_DIR, "src/constants/touch-timing.gpui.ts"),
    native: path.join(APP_DIR, "src/constants/touch-timing.ts"),
    web: path.join(APP_DIR, "src/constants/touch-timing.ts"),
  },
  {
    label: "press highlight",
    origin: path.join(APP_DIR, "src/components/sidebar-workspace-list.tsx"),
    specifier: "@/components/ui/press-highlight",
    gpui: path.join(APP_DIR, "src/components/ui/press-highlight.gpui.tsx"),
    native: path.join(APP_DIR, "src/components/ui/press-highlight.native.tsx"),
    web: path.join(APP_DIR, "src/components/ui/press-highlight.tsx"),
  },
  {
    label: "window chrome host",
    origin: path.join(APP_DIR, "src/utils/desktop-window.tsx"),
    specifier: "../desktop/window-chrome-host",
    gpui: path.join(APP_DIR, "src/desktop/window-chrome-host.gpui.ts"),
    native: path.join(APP_DIR, "src/desktop/window-chrome-host.ts"),
    web: path.join(APP_DIR, "src/desktop/window-chrome-host.web.ts"),
  },
  {
    label: "titlebar drag surface",
    origin: path.join(APP_DIR, "src/components/headers/screen-header.tsx"),
    specifier: "../desktop/titlebar-drag-surface",
    gpui: path.join(APP_DIR, "src/components/desktop/titlebar-drag-surface.gpui.tsx"),
    native: path.join(APP_DIR, "src/components/desktop/titlebar-drag-surface.tsx"),
    web: path.join(APP_DIR, "src/components/desktop/titlebar-drag-surface.web.tsx"),
  },
  {
    label: "caption button",
    origin: path.join(APP_DIR, "src/components/desktop/window-controls.tsx"),
    specifier: "./caption-button",
    gpui: path.join(APP_DIR, "src/components/desktop/caption-button.gpui.tsx"),
    native: path.join(APP_DIR, "src/components/desktop/caption-button.tsx"),
    web: path.join(APP_DIR, "src/components/desktop/caption-button.tsx"),
  },
  {
    label: "diff surface",
    origin: path.join(APP_DIR, "src/git/diff-document/index.tsx"),
    specifier: "./surface",
    gpui: path.join(APP_DIR, "src/git/diff-document/surface.gpui.tsx"),
    native: path.join(APP_DIR, "src/git/diff-document/surface.native.tsx"),
    web: path.join(APP_DIR, "src/git/diff-document/surface.web.tsx"),
  },
  {
    label: "zoomable viewport",
    origin: path.join(APP_DIR, "src/components/zoomable-viewport/image.tsx"),
    specifier: "./index",
    gpui: path.join(APP_DIR, "src/components/zoomable-viewport/index.gpui.tsx"),
    native: path.join(APP_DIR, "src/components/zoomable-viewport/index.tsx"),
    web: path.join(APP_DIR, "src/components/zoomable-viewport/index.web.tsx"),
  },
  {
    label: "file drop zone",
    origin: path.join(APP_DIR, "src/panels/agent-panel.tsx"),
    specifier: "../components/file-drop/file-drop-zone",
    gpui: path.join(APP_DIR, "src/components/file-drop/file-drop-zone.gpui.tsx"),
    native: path.join(APP_DIR, "src/components/file-drop/file-drop-zone.tsx"),
    web: path.join(APP_DIR, "src/components/file-drop/file-drop-zone.tsx"),
  },
  {
    label: "read desktop file bytes",
    origin: path.join(APP_DIR, "src/attachments/selected-file.ts"),
    specifier: "./read-desktop-file-bytes",
    gpui: path.join(APP_DIR, "src/attachments/read-desktop-file-bytes.gpui.ts"),
    native: path.join(APP_DIR, "src/attachments/read-desktop-file-bytes.ts"),
    web: path.join(APP_DIR, "src/attachments/read-desktop-file-bytes.ts"),
  },
  {
    label: "native end pin",
    origin: path.join(APP_DIR, "src/agent-stream/strategy-native.tsx"),
    specifier: "./native-end-pin",
    gpui: path.join(APP_DIR, "src/agent-stream/native-end-pin.gpui.tsx"),
    native: path.join(APP_DIR, "src/agent-stream/native-end-pin.tsx"),
    web: path.join(APP_DIR, "src/agent-stream/native-end-pin.tsx"),
  },
  {
    label: "terminal autofocus",
    origin: path.join(APP_DIR, "src/components/terminal-pane.tsx"),
    specifier: "./terminal-autofocus",
    gpui: path.join(APP_DIR, "src/components/terminal-autofocus.gpui.ts"),
    native: path.join(APP_DIR, "src/components/terminal-autofocus.ts"),
    web: path.join(APP_DIR, "src/components/terminal-autofocus.web.ts"),
  },
  {
    label: "terminal emulator",
    origin: path.join(APP_DIR, "src/components/terminal-pane.tsx"),
    specifier: "./terminal-emulator",
    gpui: path.join(APP_DIR, "src/components/terminal-emulator.gpui.tsx"),
    native: path.join(APP_DIR, "src/components/terminal-emulator.native.tsx"),
    web: path.join(APP_DIR, "src/components/terminal-emulator.tsx"),
  },
  {
    label: "pane-find shortcut",
    origin: path.join(APP_DIR, "src/pane-find/index.tsx"),
    specifier: "./shortcut",
    gpui: path.join(APP_DIR, "src/pane-find/shortcut.gpui.ts"),
    native: path.join(APP_DIR, "src/pane-find/shortcut.ts"),
    web: path.join(APP_DIR, "src/pane-find/shortcut.web.ts"),
  },
  {
    label: "pane-find escape key",
    origin: path.join(APP_DIR, "src/pane-find/index.tsx"),
    specifier: "./escape-key",
    gpui: path.join(APP_DIR, "src/pane-find/escape-key.gpui.ts"),
    native: path.join(APP_DIR, "src/pane-find/escape-key.ts"),
    web: path.join(APP_DIR, "src/pane-find/escape-key.web.ts"),
  },
  {
    label: "chat find",
    origin: path.join(APP_DIR, "src/agent-stream/view.tsx"),
    specifier: "./chat-find",
    gpui: path.join(APP_DIR, "src/agent-stream/chat-find/index.gpui.tsx"),
    native: path.join(APP_DIR, "src/agent-stream/chat-find/index.tsx"),
    web: path.join(APP_DIR, "src/agent-stream/chat-find/index.web.tsx"),
  },
  {
    label: "chat find surface",
    origin: path.join(APP_DIR, "src/components/markdown/renderer.tsx"),
    specifier: "../../agent-stream/chat-find/surface",
    gpui: path.join(APP_DIR, "src/agent-stream/chat-find/surface/index.gpui.tsx"),
    native: path.join(APP_DIR, "src/agent-stream/chat-find/surface/index.tsx"),
    web: path.join(APP_DIR, "src/agent-stream/chat-find/surface/index.tsx"),
  },
  {
    label: "startup splash logo",
    origin: path.join(APP_DIR, "src/screens/startup-splash-screen.tsx"),
    specifier: "./startup-splash-logo",
    gpui: path.join(APP_DIR, "src/screens/startup-splash-logo/index.gpui.tsx"),
    native: path.join(APP_DIR, "src/screens/startup-splash-logo/index.tsx"),
    web: path.join(APP_DIR, "src/screens/startup-splash-logo/index.web.tsx"),
  },
  {
    label: "workspace tabs scroll",
    origin: path.join(APP_DIR, "src/screens/workspace/tabs/tab-strip.tsx"),
    specifier: "../workspace-tabs-scroll",
    gpui: path.join(APP_DIR, "src/screens/workspace/workspace-tabs-scroll.gpui.ts"),
    native: path.join(APP_DIR, "src/screens/workspace/workspace-tabs-scroll.native.ts"),
    web: path.join(APP_DIR, "src/screens/workspace/workspace-tabs-scroll.web.ts"),
  },
  {
    label: "dnd pointer driver",
    origin: path.join(APP_DIR, "src/dnd/internal/components.tsx"),
    specifier: "./driver/pointer-driver",
    gpui: path.join(APP_DIR, "src/dnd/internal/driver/pointer-driver.gpui.tsx"),
    native: path.join(APP_DIR, "src/dnd/internal/driver/pointer-driver.native.tsx"),
    web: path.join(APP_DIR, "src/dnd/internal/driver/pointer-driver.web.tsx"),
  },
  {
    label: "editor capabilities",
    origin: path.join(APP_DIR, "src/file-panels/source/panel.tsx"),
    specifier: "./editor/capabilities",
    gpui: path.join(APP_DIR, "src/file-panels/source/editor/capabilities.gpui.ts"),
    native: path.join(APP_DIR, "src/file-panels/source/editor/capabilities.ts"),
    web: path.join(APP_DIR, "src/file-panels/source/editor/capabilities.web.ts"),
  },
  {
    label: "editor view",
    origin: path.join(APP_DIR, "src/file-panels/source/panel.tsx"),
    specifier: "./editor/view",
    gpui: path.join(APP_DIR, "src/file-panels/source/editor/view.gpui.tsx"),
    native: path.join(APP_DIR, "src/file-panels/source/editor/view.tsx"),
    web: path.join(APP_DIR, "src/file-panels/source/editor/view.web.tsx"),
  },
  {
    label: "photo capture",
    origin: path.join(APP_DIR, "src/composer/index.tsx"),
    specifier: "../photo-capture",
    gpui: path.join(APP_DIR, "src/photo-capture/index.gpui.ts"),
    native: path.join(APP_DIR, "src/photo-capture/index.native.ts"),
    web: path.join(APP_DIR, "src/photo-capture/index.web.ts"),
  },
  {
    label: "viewport window",
    origin: path.join(APP_DIR, "src/components/sidebar/sidebar-list-scroll.tsx"),
    specifier: "../viewport-window",
    gpui: path.join(APP_DIR, "src/components/viewport-window/index.gpui.tsx"),
    native: path.join(APP_DIR, "src/components/viewport-window/index.tsx"),
    web: path.join(APP_DIR, "src/components/viewport-window/index.web.tsx"),
  },
  {
    label: "initial theme",
    origin: path.join(APP_DIR, "src/styles/unistyles.ts"),
    specifier: "./initial-theme",
    gpui: path.join(APP_DIR, "src/styles/initial-theme.gpui.ts"),
    native: path.join(APP_DIR, "src/styles/initial-theme.ts"),
    web: path.join(APP_DIR, "src/styles/initial-theme.ts"),
  },
  {
    label: "initial settings",
    origin: path.join(APP_DIR, "src/hooks/use-settings/index.ts"),
    specifier: "./initial-settings",
    gpui: path.join(APP_DIR, "src/hooks/use-settings/initial-settings.gpui.ts"),
    native: path.join(APP_DIR, "src/hooks/use-settings/initial-settings.ts"),
    web: path.join(APP_DIR, "src/hooks/use-settings/initial-settings.ts"),
  },
  {
    label: "apply root font",
    origin: path.join(APP_DIR, "src/appearance/apply.ts"),
    specifier: "./apply-root-font",
    gpui: path.join(APP_DIR, "src/appearance/apply-root-font.gpui.ts"),
    native: path.join(APP_DIR, "src/appearance/apply-root-font.ts"),
    web: path.join(APP_DIR, "src/appearance/apply-root-font.web.ts"),
  },
  {
    label: "image context menu actions",
    origin: path.join(APP_DIR, "src/components/image-context-menu/index.tsx"),
    specifier: "./actions",
    gpui: path.join(APP_DIR, "src/components/image-context-menu/actions.gpui.ts"),
    native: path.join(APP_DIR, "src/components/image-context-menu/actions.ts"),
    web: path.join(APP_DIR, "src/components/image-context-menu/actions.ts"),
  },
  {
    label: "resize drag cursor",
    origin: path.join(APP_DIR, "src/components/resize-handle/handle.tsx"),
    specifier: "./drag-cursor",
    gpui: path.join(APP_DIR, "src/components/resize-handle/drag-cursor.gpui.tsx"),
    native: path.join(APP_DIR, "src/components/resize-handle/drag-cursor.ts"),
    web: path.join(APP_DIR, "src/components/resize-handle/drag-cursor.web.ts"),
  },
  {
    label: "markdown link hover",
    origin: path.join(APP_DIR, "src/components/markdown/renderer.tsx"),
    specifier: "./link-hover",
    gpui: path.join(APP_DIR, "src/components/markdown/link-hover/index.gpui.tsx"),
    native: path.join(APP_DIR, "src/components/markdown/link-hover/index.tsx"),
    web: path.join(APP_DIR, "src/components/markdown/link-hover/index.tsx"),
  },
  {
    label: "overlay registration",
    origin: path.join(APP_DIR, "src/keyboard/internal/overlay.ts"),
    specifier: "./overlay-registration",
    gpui: path.join(APP_DIR, "src/keyboard/internal/overlay-registration.gpui.ts"),
    native: path.join(APP_DIR, "src/keyboard/internal/overlay-registration.ts"),
    web: path.join(APP_DIR, "src/keyboard/internal/overlay-registration.web.ts"),
  },
  {
    label: "focus origin",
    origin: path.join(APP_DIR, "src/components/model-browser.tsx"),
    specifier: "@/components/ui/focus-origin",
    gpui: path.join(APP_DIR, "src/components/ui/focus-origin.gpui.ts"),
    native: path.join(APP_DIR, "src/components/ui/focus-origin.ts"),
    web: path.join(APP_DIR, "src/components/ui/focus-origin.web.ts"),
  },
  {
    label: "scroll active option",
    origin: path.join(APP_DIR, "src/hosts/host-chooser.tsx"),
    specifier: "@/components/ui/scroll-active-option",
    gpui: path.join(APP_DIR, "src/components/ui/scroll-active-option.gpui.ts"),
    native: path.join(APP_DIR, "src/components/ui/scroll-active-option.ts"),
    web: path.join(APP_DIR, "src/components/ui/scroll-active-option.web.ts"),
  },
  {
    label: "model browser focus",
    origin: path.join(APP_DIR, "src/components/model-browser.tsx"),
    specifier: "@/components/model-browser-focus",
    gpui: path.join(APP_DIR, "src/components/model-browser-focus.gpui.ts"),
    native: path.join(APP_DIR, "src/components/model-browser-focus.ts"),
    web: path.join(APP_DIR, "src/components/model-browser-focus.web.ts"),
  },
  {
    label: "add project flow focused control",
    origin: path.join(APP_DIR, "src/add-project-flow/index.tsx"),
    specifier: "./focused-control",
    gpui: path.join(APP_DIR, "src/add-project-flow/focused-control.gpui.ts"),
    native: path.join(APP_DIR, "src/add-project-flow/focused-control.ts"),
    web: path.join(APP_DIR, "src/add-project-flow/focused-control.web.ts"),
  },
  {
    label: "use enter to unarchive",
    origin: path.join(APP_DIR, "src/screens/workspace/workspace-route-state-views.tsx"),
    specifier: "@/screens/workspace/use-enter-to-unarchive",
    gpui: path.join(APP_DIR, "src/screens/workspace/use-enter-to-unarchive.gpui.ts"),
    native: path.join(APP_DIR, "src/screens/workspace/use-enter-to-unarchive.ts"),
    web: path.join(APP_DIR, "src/screens/workspace/use-enter-to-unarchive.web.ts"),
  },
  {
    label: "anchor move listener",
    origin: path.join(APP_DIR, "src/components/ui/hover-card.tsx"),
    specifier: "./anchor-move-listener",
    gpui: path.join(APP_DIR, "src/components/ui/anchor-move-listener.gpui.ts"),
    native: path.join(APP_DIR, "src/components/ui/anchor-move-listener.ts"),
    web: path.join(APP_DIR, "src/components/ui/anchor-move-listener.web.ts"),
  },
  {
    label: "tooltip focus",
    origin: path.join(APP_DIR, "src/components/ui/tooltip.tsx"),
    specifier: "./tooltip-focus",
    gpui: path.join(APP_DIR, "src/components/ui/tooltip-focus.gpui.ts"),
    native: path.join(APP_DIR, "src/components/ui/tooltip-focus.ts"),
    web: path.join(APP_DIR, "src/components/ui/tooltip-focus.web.ts"),
  },
  {
    label: "middle click close",
    origin: path.join(APP_DIR, "src/screens/workspace/tabs/tab-strip.tsx"),
    specifier: "./middle-click-close",
    gpui: path.join(APP_DIR, "src/screens/workspace/tabs/middle-click-close.gpui.ts"),
    native: path.join(APP_DIR, "src/screens/workspace/tabs/middle-click-close.ts"),
    web: path.join(APP_DIR, "src/screens/workspace/tabs/middle-click-close.web.ts"),
  },
  {
    label: "hover safe zone",
    origin: path.join(APP_DIR, "src/components/ui/hover-card.tsx"),
    specifier: "@/hooks/use-hover-safe-zone",
    gpui: path.join(APP_DIR, "src/hooks/use-hover-safe-zone.gpui.ts"),
    native: path.join(APP_DIR, "src/hooks/use-hover-safe-zone.ts"),
    web: path.join(APP_DIR, "src/hooks/use-hover-safe-zone.web.ts"),
  },
  {
    label: "combobox placement policy",
    origin: path.join(APP_DIR, "src/components/ui/combobox.tsx"),
    specifier: "./combobox-placement-policy",
    gpui: path.join(APP_DIR, "src/components/ui/combobox-placement-policy.gpui.ts"),
    native: path.join(APP_DIR, "src/components/ui/combobox-placement-policy.ts"),
    web: path.join(APP_DIR, "src/components/ui/combobox-placement-policy.web.ts"),
  },
  {
    label: "paseo-compression",
    origin: path.join(APP_DIR, "src/runtime/frame-codecs.ts"),
    specifier: "../../modules/paseo-compression",
    gpui: path.join(APP_DIR, "modules/paseo-compression/index.gpui.ts"),
    native: path.join(APP_DIR, "modules/paseo-compression/index.ts"),
    web: path.join(APP_DIR, "modules/paseo-compression/index.ts"),
  },
  {
    label: "network change listener",
    origin: path.join(APP_DIR, "src/navigation/host-runtime-bootstrap.ts"),
    specifier: "../runtime/network-change-listener",
    gpui: path.join(APP_DIR, "src/runtime/network-change-listener.gpui.ts"),
    native: path.join(APP_DIR, "src/runtime/network-change-listener.ts"),
    web: path.join(APP_DIR, "src/runtime/network-change-listener.web.ts"),
  },
  {
    label: "lucide catalog",
    origin: path.join(APP_DIR, "src/plugins/lucide-catalog/index.ts"),
    specifier: "./catalog",
    gpui: path.join(APP_DIR, "src/plugins/lucide-catalog/catalog.gpui.ts"),
    native: path.join(APP_DIR, "src/plugins/lucide-catalog/catalog.ts"),
    web: path.join(APP_DIR, "src/plugins/lucide-catalog/catalog.ts"),
  },
  {
    label: "chat column rail",
    origin: path.join(APP_DIR, "src/agent-stream/view.tsx"),
    specifier: "../chat-rail",
    gpui: path.join(APP_DIR, "src/chat-rail/index.gpui.tsx"),
    native: path.join(APP_DIR, "src/chat-rail/index.native.tsx"),
    web: path.join(APP_DIR, "src/chat-rail/index.web.tsx"),
  },
  {
    label: "chat outline rail",
    origin: path.join(APP_DIR, "src/agent-stream/view.tsx"),
    specifier: "./chat-outline/rail",
    gpui: path.join(APP_DIR, "src/agent-stream/chat-outline/rail.gpui.tsx"),
    native: path.join(APP_DIR, "src/agent-stream/chat-outline/rail.tsx"),
    web: path.join(APP_DIR, "src/agent-stream/chat-outline/rail.web.tsx"),
  },
  {
    label: "chat outline rail wheel",
    origin: path.join(APP_DIR, "src/agent-stream/chat-outline/outline-rail/index.tsx"),
    specifier: "./use-rail-wheel",
    gpui: path.join(APP_DIR, "src/agent-stream/chat-outline/outline-rail/use-rail-wheel.gpui.ts"),
    native: path.join(APP_DIR, "src/agent-stream/chat-outline/outline-rail/use-rail-wheel.ts"),
    web: path.join(APP_DIR, "src/agent-stream/chat-outline/outline-rail/use-rail-wheel.web.ts"),
  },
  {
    label: "chat outline outside press",
    origin: path.join(APP_DIR, "src/agent-stream/chat-outline/outline-rail/index.tsx"),
    specifier: "./use-outside-press",
    gpui: path.join(APP_DIR, "src/agent-stream/chat-outline/outline-rail/use-outside-press.ts"),
    native: path.join(APP_DIR, "src/agent-stream/chat-outline/outline-rail/use-outside-press.ts"),
    web: path.join(APP_DIR, "src/agent-stream/chat-outline/outline-rail/use-outside-press.web.ts"),
  },
  {
    label: "window exit",
    origin: path.join(APP_DIR, "src/agent-stream/chat-outline/outline-rail/index.tsx"),
    specifier: "@/hooks/use-window-exit",
    gpui: path.join(APP_DIR, "src/hooks/use-window-exit.ts"),
    native: path.join(APP_DIR, "src/hooks/use-window-exit.ts"),
    web: path.join(APP_DIR, "src/hooks/use-window-exit.web.ts"),
  },
  {
    label: "prompt editor",
    origin: path.join(APP_DIR, "src/rich-text/index.ts"),
    specifier: "./prompt/prompt-editor",
    gpui: path.join(APP_DIR, "src/rich-text/prompt/prompt-editor.gpui.tsx"),
    native: path.join(APP_DIR, "src/rich-text/prompt/prompt-editor.tsx"),
    web: path.join(APP_DIR, "src/rich-text/prompt/prompt-editor.web.tsx"),
  },
  {
    label: "prompt text",
    origin: path.join(APP_DIR, "src/rich-text/index.ts"),
    specifier: "./internal/prompt-text",
    gpui: path.join(APP_DIR, "src/rich-text/internal/prompt-text.gpui.tsx"),
    native: path.join(APP_DIR, "src/rich-text/internal/prompt-text.tsx"),
    web: path.join(APP_DIR, "src/rich-text/internal/prompt-text.web.tsx"),
  },
  {
    label: "client info",
    origin: path.join(APP_DIR, "src/runtime/host-runtime.ts"),
    specifier: "../devices/client-info",
    gpui: path.join(APP_DIR, "src/devices/client-info.gpui.ts"),
    native: path.join(APP_DIR, "src/devices/client-info.native.ts"),
    web: path.join(APP_DIR, "src/devices/client-info.ts"),
  },
  {
    label: "diagnostic client runtime",
    origin: path.join(APP_DIR, "src/components/app-diagnostic-host.tsx"),
    specifier: "../diagnostics/client-runtime",
    gpui: path.join(APP_DIR, "src/diagnostics/client-runtime.gpui.ts"),
    native: path.join(APP_DIR, "src/diagnostics/client-runtime.ts"),
    web: path.join(APP_DIR, "src/diagnostics/client-runtime.ts"),
  },
];

// The file each non-GPUI target resolves: Electron may have its own, otherwise the platform's
// native or web file.
function expectedFile(
  item: (typeof CASES)[number],
  target: { expected: "native" | "web" | "electron" },
): string {
  if (target.expected === "electron") return "electron" in item ? item.electron : item.web;
  return item[target.expected];
}

afterEach(() => {
  delete require.cache[path.join(APP_DIR, "metro.config.cjs")];
});

describe("GPUI Metro platform rule", () => {
  test("GPUI resolves .gpui.* files ahead of .desktop, .native, and base files", () => {
    const config = require(path.join(GPUI_DIR, "desktop/metro.config.js")) as MetroConfig;
    const resolver = require(require.resolve("metro-resolver", { paths: [GPUI_DIR] })) as {
      resolve: (...args: unknown[]) => unknown;
    };

    for (const item of CASES) {
      const ctx = createResolutionContext(item.origin, config.resolver.sourceExts, true, resolver);
      expect(
        config.resolver.resolveRequest(ctx, item.specifier, "desktop").filePath,
        item.label,
      ).toBe(item.gpui);
    }

    // GPUI must resolve @/ alias specifiers for window chrome modules to .gpui.*.
    for (const [alias, expected] of [
      ["@/audio/output-mute", path.join(APP_DIR, "src/audio/output-mute.gpui.ts")],
      [
        "@/desktop/window-chrome-host",
        path.join(APP_DIR, "src/desktop/window-chrome-host.gpui.ts"),
      ],
      [
        "@/components/desktop/titlebar-drag-surface",
        path.join(APP_DIR, "src/components/desktop/titlebar-drag-surface.gpui.tsx"),
      ],
      [
        "@/components/desktop/caption-button",
        path.join(APP_DIR, "src/components/desktop/caption-button.gpui.tsx"),
      ],
      [
        "@/components/file-drop/file-drop-zone",
        path.join(APP_DIR, "src/components/file-drop/file-drop-zone.gpui.tsx"),
      ],
      [
        "@/screens/workspace/workspace-tabs-scroll",
        path.join(APP_DIR, "src/screens/workspace/workspace-tabs-scroll.gpui.ts"),
      ],
      [
        "@/components/viewport-window",
        path.join(APP_DIR, "src/components/viewport-window/index.gpui.tsx"),
      ],
      ["@/devices/client-info", path.join(APP_DIR, "src/devices/client-info.gpui.ts")],
      [
        "@/diagnostics/client-runtime",
        path.join(APP_DIR, "src/diagnostics/client-runtime.gpui.ts"),
      ],
    ] as const) {
      const ctx = createResolutionContext(
        path.join(APP_DIR, "src/app/_layout.tsx"),
        config.resolver.sourceExts,
        true,
        resolver,
      );
      expect(config.resolver.resolveRequest(ctx, alias, "desktop").filePath, alias).toBe(expected);
    }

    // GPUI must not pick Electron's .electron.* files as "desktop".
    const browserCtx = createResolutionContext(
      path.join(APP_DIR, "src/components/split-container.tsx"),
      config.resolver.sourceExts,
      true,
      resolver,
    );
    expect(
      config.resolver.resolveRequest(browserCtx, "@/desktop/browser/pane", "desktop").filePath,
    ).toBe(path.join(APP_DIR, "src/desktop/browser/pane/index.tsx"));
  });

  test("iOS, Android, web, and Electron never resolve .gpui.* files", () => {
    const relativeCases = CASES.filter((item) => !item.specifier.startsWith("@/"));
    const standard = loadAppMetroConfig();
    const electron = loadAppMetroConfig("electron");
    const targets = [
      { ...standard, platform: "ios", preferNative: true, expected: "native" as const },
      { ...standard, platform: "android", preferNative: true, expected: "native" as const },
      { ...standard, platform: "web", preferNative: false, expected: "web" as const },
      {
        ...electron,
        platform: "web",
        preferNative: false,
        expected: "electron" as const,
      },
    ];

    for (const target of targets) {
      for (const item of relativeCases) {
        const ctx = createResolutionContext(
          item.origin,
          target.config.resolver.sourceExts,
          target.preferNative,
          target.resolver,
        );
        const filePath = target.config.resolver.resolveRequest(
          ctx,
          item.specifier,
          target.platform,
        ).filePath;
        const expected = expectedFile(item, target);
        expect(filePath, `${target.platform}: ${item.label}`).toBe(expected);
        expect(filePath).not.toContain(".gpui.");
      }
    }
  });

  function createDesktopResolver(options?: { enablePackageExports?: boolean }) {
    const config = require(path.join(GPUI_DIR, "desktop/metro.config.js")) as MetroConfig;
    const resolver = require(require.resolve("metro-resolver", { paths: [GPUI_DIR] })) as {
      resolve: (...args: unknown[]) => unknown;
    };
    const readPkg = (pkgJsonPath: string) => {
      try {
        return JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      } catch {
        return null;
      }
    };
    return (origin: string, specifier: string) => {
      const baseCtx = createResolutionContext(origin, config.resolver.sourceExts, true, resolver);
      const ctx = options?.enablePackageExports
        ? {
            ...baseCtx,
            unstable_enablePackageExports: true,
            getPackage: readPkg,
            getPackageForModule: (modulePath: string) => {
              let dir = path.dirname(modulePath);
              while (true) {
                const candidate = path.join(dir, "package.json");
                const packageJson = readPkg(candidate);
                if (packageJson) {
                  return {
                    rootPath: dir,
                    packageJson,
                    packageRelativePath: path.relative(dir, modulePath),
                  };
                }
                const parent = path.dirname(dir);
                if (parent === dir) return null;
                dir = parent;
              }
            },
          }
        : baseCtx;
      return config.resolver.resolveRequest(ctx, specifier, "desktop").filePath;
    };
  }

  function walkGpuiImportGraph(entry: string, extraSourceRoots: string[] = []) {
    const resolve = createDesktopResolver();
    const sourceRoots = [
      path.join(APP_DIR, "src") + path.sep,
      path.join(APP_DIR, "../paseo-code-editor/src") + path.sep,
      path.join(APP_DIR, "../paseo-rich-prompt/src") + path.sep,
      path.join(APP_DIR, "../paseo-ghostty-terminal/src") + path.sep,
      ...extraSourceRoots,
    ];
    const visited = new Set<string>();
    const specifiers = new Set<string>();
    const bareImports: Array<{ origin: string; specifier: string }> = [];
    const pending = [entry];
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"), true, true);
      for (const { fileName: specifier } of importedFiles) {
        specifiers.add(specifier);
        if (!specifier.startsWith(".") && !specifier.startsWith("@/")) {
          bareImports.push({ origin: file, specifier });
          continue;
        }
        const resolved = resolve(file, specifier);
        const followed = sourceRoots.some((root) => resolved?.startsWith(root));
        if (resolved && followed && /\.[cm]?[jt]sx?$/.test(resolved)) {
          pending.push(resolved);
        }
      }
    }
    return {
      visited,
      specifiers,
      bareImports,
      resolve,
    };
  }

  test("the GPUI diff surface's import graph never reaches React Native Skia", () => {
    const { visited, bareImports } = walkGpuiImportGraph(
      path.join(APP_DIR, "src/git/diff-document/surface.gpui.tsx"),
    );

    expect(visited.size).toBeGreaterThan(1);
    expect(
      bareImports
        .map((entry) => entry.specifier)
        .filter((name) => name.includes("react-native-skia")),
    ).toEqual([]);
    expect(
      [...visited].filter((file) => /diff-document[\\/](text|paint)\.native\./.test(file)),
    ).toEqual([]);
  });

  test("the GPUI terminal's import graph never reaches xterm or the mobile terminal module", () => {
    const { visited, specifiers } = walkGpuiImportGraph(
      path.join(APP_DIR, "src/components/terminal-emulator.gpui.tsx"),
    );

    expect(visited).toContain(path.join(APP_DIR, "../paseo-ghostty-terminal/src/index.ts"));
    expect(
      [...specifiers].filter(
        (name) => name.startsWith("@xterm/") || name.includes("modules/paseo-terminal"),
      ),
    ).toEqual([]);
  });

  test("the GPUI dnd pointer driver never pulls in native pan, haptics, worklets, or content-drag", () => {
    const { visited, specifiers } = walkGpuiImportGraph(
      path.join(APP_DIR, "src/dnd/internal/driver/pointer-driver.gpui.tsx"),
    );

    expect(
      [...visited].filter((file) => /use-native-pan|native-drag-group|content-drag/.test(file)),
    ).toEqual([]);
    expect(
      [...specifiers].filter(
        (name) =>
          name === "expo-haptics" ||
          name === "react-native-worklets" ||
          name.includes("content-drag"),
      ),
    ).toEqual([]);
  });

  function getRuntimeImportSpecifiers(filePath: string): string[] {
    const source = readFileSync(filePath, "utf8");
    const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
    const specifiers: string[] = [];

    for (const statement of sourceFile.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const clause = statement.importClause;
        if (clause?.isTypeOnly) continue;
        if (
          clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          continue;
        }
        specifiers.push(statement.moduleSpecifier.text);
        continue;
      }
      if (
        ts.isExportDeclaration(statement) &&
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        if (statement.isTypeOnly) continue;
        if (
          statement.exportClause &&
          ts.isNamedExports(statement.exportClause) &&
          statement.exportClause.elements.every((el) => el.isTypeOnly)
        ) {
          continue;
        }
        specifiers.push(statement.moduleSpecifier.text);
      }
    }

    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
        const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        if (isRequire || isDynamicImport) {
          specifiers.push(node.arguments[0].text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    return specifiers;
  }

  test("the GPUI native end pin resolves without self-cycling", () => {
    const entry = path.join(APP_DIR, "src/agent-stream/native-end-pin.gpui.tsx");
    const resolve = createDesktopResolver();
    const runtimeSpecifiers = getRuntimeImportSpecifiers(entry).filter(
      (specifier) => specifier.startsWith(".") || specifier.startsWith("@/"),
    );
    const runtimeResolved = runtimeSpecifiers.map((specifier) => resolve(entry, specifier));

    expect(runtimeResolved).not.toContain(entry);
    expect(runtimeResolved.filter((file) => file?.endsWith("native-end-pin.tsx"))).toEqual([]);
    expect(runtimeResolved).toContain(
      path.join(APP_DIR, "src/agent-stream/use-committed-content-size.ts"),
    );

    const { visited } = walkGpuiImportGraph(entry);
    expect([...visited].filter((file) => file.endsWith("native-end-pin.tsx"))).toEqual([]);
  });

  test("the GPUI viewport window never pulls in react-dom or the web host", () => {
    const { visited, bareImports } = walkGpuiImportGraph(
      path.join(APP_DIR, "src/components/viewport-window/index.gpui.tsx"),
    );

    expect(visited.size).toBeGreaterThan(1);
    expect(
      [...visited].filter((file) => /index\.web\.tsx$|viewport-window-model\.ts$/.test(file)),
    ).toEqual([]);
    expect(
      bareImports.map((entry) => entry.specifier).filter((name) => name === "react-dom"),
    ).toEqual([]);
  });

  test("the GPUI switch cover surface resolves to the Reanimated implementation without self-cycling or pulling native", () => {
    const { visited } = walkGpuiImportGraph(
      path.join(APP_DIR, "src/mobile-panels/switch-cover-surface.gpui.tsx"),
    );

    expect(visited).toContain(path.join(APP_DIR, "src/mobile-panels/switch-cover-reanimated.tsx"));
    expect([...visited].filter((file) => file.endsWith("switch-cover-surface.native.tsx"))).toEqual(
      [],
    );
  });

  test("the GPUI code editor's import graph reaches paseo-code-editor and never reaches CodeMirror or Lezer", () => {
    const { visited, specifiers } = walkGpuiImportGraph(
      path.join(APP_DIR, "src/file-panels/source/editor/view.gpui.tsx"),
    );

    expect(visited).toContain(path.join(APP_DIR, "../paseo-code-editor/src/index.ts"));
    expect(visited).toContain(path.join(APP_DIR, "src/file-panels/source/find/index.gpui.tsx"));
    expect(
      [...specifiers].filter(
        (name) => name.startsWith("@codemirror/") || name.startsWith("@lezer/"),
      ),
    ).toEqual([]);
  });

  test("the GPUI rich prompt seams reach paseo-rich-prompt and never reach TipTap or paste-input", () => {
    const editorGraph = walkGpuiImportGraph(
      path.join(APP_DIR, "src/rich-text/prompt/prompt-editor.gpui.tsx"),
    );
    const textGraph = walkGpuiImportGraph(
      path.join(APP_DIR, "src/rich-text/internal/prompt-text.gpui.tsx"),
    );

    const richPromptEntry = path.join(APP_DIR, "../paseo-rich-prompt/src/index.ts");
    expect(editorGraph.visited).toContain(richPromptEntry);
    expect(textGraph.visited).toContain(richPromptEntry);

    for (const graph of [editorGraph, textGraph]) {
      expect(
        [...graph.specifiers].filter(
          (name) => name.startsWith("@tiptap/") || name === "@mattermost/react-native-paste-input",
        ),
      ).toEqual([]);
    }
  });

  // Only a bundle runs this plugin, and it rejects some export shapes that typecheck.
  test("React Native codegen accepts the native GPUI packages' bindings", () => {
    const { transformSync } = require("@babel/core") as typeof import("@babel/core");
    const packages = [
      {
        sources: path.join(APP_DIR, "../paseo-ghostty-terminal/src"),
        files: ["index.ts", "GhosttyTerminalViewNativeComponent.ts"],
      },
      {
        sources: path.join(APP_DIR, "../paseo-code-editor/src"),
        files: ["index.ts", "CodeEditorViewNativeComponent.ts"],
      },
      {
        sources: path.join(GPUI_DIR, "lucide-icon/src"),
        files: ["index.ts", "create-icon.ts", "PaseoLucideIconViewNativeComponent.ts"],
      },
      {
        sources: path.join(APP_DIR, "../paseo-rich-prompt/src"),
        files: [
          "index.ts",
          "PromptEditorViewNativeComponent.ts",
          "PromptTextViewNativeComponent.ts",
        ],
      },
    ];

    for (const pkg of packages) {
      for (const name of pkg.files) {
        const file = path.join(pkg.sources, name);
        expect(() =>
          transformSync(readFileSync(file, "utf8"), {
            filename: file,
            babelrc: false,
            configFile: false,
            parserOpts: { plugins: ["typescript"] },
            plugins: [require.resolve("@react-native/babel-plugin-codegen")],
          }),
        ).not.toThrow();
      }
    }
  });

  test("the GPUI AttachmentLightbox import graph resolves expo-image to the GPUI adapter", () => {
    const graph = walkGpuiImportGraph(path.join(APP_DIR, "src/components/attachment-lightbox.tsx"));
    const expoImageResolutions = graph.bareImports
      .filter((entry) => entry.specifier === "expo-image")
      .map((entry) => graph.resolve(entry.origin, entry.specifier));

    expect(expoImageResolutions.length).toBeGreaterThanOrEqual(1);
    for (const resolved of expoImageResolutions) {
      expect(resolved).toBe(path.join(GPUI_DIR, "adapters/expo-image.js"));
    }
    expect(
      graph.visited.has(path.join(APP_DIR, "src/components/zoomable-viewport/index.gpui.tsx")),
    ).toBe(true);
  });

  test("the GPUI StartupSplashScreen uses the GPUI splash logo seam and masked-view adapter", () => {
    const splashGraph = walkGpuiImportGraph(
      path.join(APP_DIR, "src/screens/startup-splash-screen.tsx"),
    );
    expect(
      splashGraph.visited.has(path.join(APP_DIR, "src/screens/startup-splash-logo/index.gpui.tsx")),
    ).toBe(true);

    const logoEntry = path.join(APP_DIR, "src/screens/startup-splash-logo/index.gpui.tsx");
    const logoGraph = walkGpuiImportGraph(logoEntry);
    const maskedResolutions = logoGraph.bareImports
      .filter((entry) => entry.specifier === "@react-native-masked-view/masked-view")
      .map((entry) => logoGraph.resolve(entry.origin, entry.specifier));
    expect(maskedResolutions.length).toBeGreaterThanOrEqual(1);
    expect([...new Set(maskedResolutions)]).toEqual([
      path.join(GPUI_DIR, "adapters/masked-view.jsx"),
    ]);
  });

  test("GPUI resolves expo-clipboard and paste-input to the GPUI adapters", () => {
    const resolve = createDesktopResolver();

    expect(resolve(path.join(APP_DIR, "src/composer/index.tsx"), "expo-clipboard")).toBe(
      path.join(GPUI_DIR, "adapters/clipboard.js"),
    );
    expect(
      resolve(
        path.join(APP_DIR, "src/components/ui/text-input/text-input.native.tsx"),
        "@mattermost/react-native-paste-input",
      ),
    ).toBe(path.join(GPUI_DIR, "adapters/paste-input.js"));
    expect(resolve(path.join(APP_DIR, "src/utils/app-version.ts"), "expo-constants")).toBe(
      path.join(GPUI_DIR, "adapters/expo-constants.js"),
    );
    expect(
      resolve(
        path.join(APP_DIR, "../../node_modules/expo-linking/build/Linking.js"),
        "./ExpoLinking",
      ),
    ).toBe(path.join(GPUI_DIR, "adapters/expo-linking.js"));
  });

  test("GPUI redirects lucide-react-native createLucideIcon and avoids bundling 1,858 catalog icons", () => {
    const resolve = createDesktopResolver();
    const expectedAdapter = path.join(GPUI_DIR, "adapters/lucide-create-icon.js");

    expect(
      resolve(
        path.join(APP_DIR, "node_modules/lucide-react-native/dist/esm/icons/circle-alert.mjs"),
        "../createLucideIcon.mjs",
      ),
    ).toBe(expectedAdapter);
    expect(
      resolve(
        path.join(APP_DIR, "node_modules/lucide-react-native/dist/cjs/icons/circle-alert.js"),
        "../createLucideIcon.js",
      ),
    ).toBe(expectedAdapter);
    expect(
      resolve(
        path.join(APP_DIR, "node_modules/lucide-react-native/dist/esm/lucide-react-native.mjs"),
        "./createLucideIcon.mjs",
      ),
    ).toBe(expectedAdapter);

    expect(
      resolve(
        path.join(APP_DIR, "src/plugins/lucide-catalog/catalog.gpui.ts"),
        "@paseo/gpui-lucide-icon",
      ),
    ).toBe(path.join(GPUI_DIR, "lucide-icon/src/index.ts"));

    // LucideProvider in _layout.tsx and useLucideContext in PaseoLucideIconView must share one module.
    const resolveWithExports = createDesktopResolver({ enablePackageExports: true });
    const layoutContext = resolveWithExports(
      path.join(APP_DIR, "src/app/_layout.tsx"),
      "lucide-react-native/context",
    );
    const nativeIconContext = resolveWithExports(
      path.join(GPUI_DIR, "lucide-icon/src/index.ts"),
      "lucide-react-native/context",
    );
    expect(nativeIconContext).toBe(layoutContext);
    expect(layoutContext).toMatch(
      /lucide-react-native[/\\]dist[/\\](?:esm|cjs)[/\\]context\.m?js$/,
    );

    // Walking the GPUI plugin lucide-catalog graph resolves catalog.gpui.ts and never pulls icon modules.
    const catalogGraph = walkGpuiImportGraph(
      path.join(APP_DIR, "src/plugins/lucide-catalog/index.ts"),
    );
    expect(
      catalogGraph.visited.has(path.join(APP_DIR, "src/plugins/lucide-catalog/catalog.gpui.ts")),
    ).toBe(true);
    expect(
      [...catalogGraph.specifiers].filter((spec) => spec.startsWith("lucide-react-native/icons/")),
    ).toEqual([]);
  });

  test("editor capabilities enable editing and Vim on GPUI and web/Electron, and disable them on mobile", async () => {
    const origin = path.join(APP_DIR, "src/file-panels/source/panel.tsx");
    const specifier = "./editor/capabilities";
    const baseFile = path.join(APP_DIR, "src/file-panels/source/editor/capabilities.ts");
    const gpuiFile = path.join(APP_DIR, "src/file-panels/source/editor/capabilities.gpui.ts");
    const webFile = path.join(APP_DIR, "src/file-panels/source/editor/capabilities.web.ts");

    const desktopResolve = createDesktopResolver();
    expect(desktopResolve(origin, specifier)).toBe(gpuiFile);

    const standard = loadAppMetroConfig();
    const electron = loadAppMetroConfig("electron");
    for (const target of [
      { ...standard, platform: "ios", preferNative: true, expected: baseFile },
      { ...standard, platform: "android", preferNative: true, expected: baseFile },
      { ...standard, platform: "web", preferNative: false, expected: webFile },
      { ...electron, platform: "web", preferNative: false, expected: webFile },
    ]) {
      const ctx = createResolutionContext(
        origin,
        target.config.resolver.sourceExts,
        target.preferNative,
        target.resolver,
      );
      expect(
        target.config.resolver.resolveRequest(ctx, specifier, target.platform).filePath,
        target.platform,
      ).toBe(target.expected);
    }

    const baseCaps = await import("../src/file-panels/source/editor/capabilities.ts");
    const gpuiCaps = await import("../src/file-panels/source/editor/capabilities.gpui.ts");
    const webCaps = await import("../src/file-panels/source/editor/capabilities.web.ts");
    expect(baseCaps).toMatchObject({
      supportsSourceEditing: false,
      supportsVimKeybindings: false,
    });
    expect(gpuiCaps).toMatchObject({
      supportsSourceEditing: true,
      supportsVimKeybindings: true,
    });
    expect(webCaps).toMatchObject({
      supportsSourceEditing: true,
      supportsVimKeybindings: true,
    });
  });

  test.each([
    path.join(APP_DIR, "src/file-pane/pane.tsx"),
    path.join(APP_DIR, "src/screens/settings-screen.tsx"),
  ])(
    "the GPUI import graph for %s never pulls in CodeMirror or Lezer",
    (entry) => {
      const { visited, specifiers } = walkGpuiImportGraph(entry);
      expect(visited.size, entry).toBeGreaterThan(1);
      expect(
        [...specifiers].filter(
          (name) => name.startsWith("@codemirror/") || name.startsWith("@lezer/"),
        ),
        entry,
      ).toEqual([]);
    },
    30_000,
  );

  test("local GPUI bootstrap and app sources never directly import @formatjs/*", () => {
    const { visited, specifiers } = walkGpuiImportGraph(path.join(GPUI_DIR, "index.js"), [
      GPUI_DIR + path.sep,
    ]);
    expect(visited.has(path.join(GPUI_DIR, "bootstrap.js"))).toBe(true);
    expect(visited.has(path.join(APP_DIR, "src/bootstrap-app-runtime.ts"))).toBe(true);
    expect(visited.has(path.join(APP_DIR, "src/root-app.tsx"))).toBe(true);
    expect([...specifiers].filter((name) => name.startsWith("@formatjs/"))).toEqual([]);
  }, 30_000);

  test("GPUI manifest uses V8 only and omits @react-native-gpui/hermes", () => {
    const manifest = JSON.parse(readFileSync(path.join(GPUI_DIR, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
    };
    expect(allDeps).not.toHaveProperty("@react-native-gpui/hermes");
    expect(allDeps).toHaveProperty("@react-native-gpui/v8");
  });
});

describe("GPUI Metro inline requires", () => {
  test("binds @noble imports once per module and still inlines requires elsewhere", async () => {
    const crypto = await transformRelayCrypto({
      configPath: path.join(GPUI_DIR, "desktop/metro.config.js"),
      platform: "desktop",
    });

    expect(crypto.nobleModules).toContain("ciphers/chacha.js");
    expect(crypto.noblePerCallRequires).toEqual({});
    expect(crypto.controlPerCallRequires).not.toEqual([]);
  }, 120_000);
});
