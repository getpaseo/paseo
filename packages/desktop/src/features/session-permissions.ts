import type { BrowserWindow, Session, WebContents } from "electron";
import type { ExternalProtocolPolicy } from "./external-protocol-policy.js";

/**
 * Subset of Electron's `Session` surface needed to enforce permission handlers.
 */
export type PermissionSessionLike = Pick<
  Session,
  "setPermissionCheckHandler" | "setPermissionRequestHandler" | "setDevicePermissionHandler"
> &
  Partial<Pick<Session, "setUSBProtectedClassesHandler" | "setBluetoothPairingHandler">>;

type SessionPermissionPolicyKind = "app" | "browser-webview";

const BROWSER_WEBVIEW_ALLOWED_PERMISSIONS = new Set<string>([
  "fullscreen",
  "clipboard-sanitized-write",
]);

const APP_ALLOWED_PERMISSIONS = new Set<string>([
  "notifications",
  "clipboard-read",
  "clipboard-sanitized-write",
  "fullscreen",
]);

const configuredSessionPolicies = new WeakMap<object, SessionPermissionPolicyKind>();

/**
 * Extracts `scheme://host[:port]` from a URL or origin string, including custom
 * privileged schemes such as `paseo://app/` whose WHATWG `URL.origin` is `"null"`.
 */
export function extractOrigin(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.origin && parsed.origin !== "null") {
      return parsed.origin;
    }
    if (parsed.protocol && parsed.host) {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return null;
  } catch {
    return null;
  }
}

function installSharedDeviceDenyHandlers(targetSession: PermissionSessionLike): void {
  targetSession.setDevicePermissionHandler(() => false);
  targetSession.setUSBProtectedClassesHandler?.((details) => details.protectedClasses);
  targetSession.setBluetoothPairingHandler?.((_details, callback) => {
    callback({ confirmed: false });
  });
}

function isTrustedAppMainFrame(input: {
  webContents: { getType: () => string } | null;
  isMainFrame: boolean;
  originCandidate: string | undefined;
  trustedOrigin: string | null;
}): boolean {
  if (input.trustedOrigin === null || !input.webContents || !input.isMainFrame) {
    return false;
  }
  if (input.webContents.getType() === "webview") {
    return false;
  }
  return extractOrigin(input.originCandidate) === input.trustedOrigin;
}

function isAudioOnlyMediaRequest(mediaTypes: unknown): boolean {
  return (
    Array.isArray(mediaTypes) &&
    mediaTypes.length > 0 &&
    mediaTypes.every((type) => type === "audio")
  );
}

/**
 * Resolves the expected origin of Paseo's own desktop UI window, returning `null`
 * if the dev server URL cannot be parsed so callers fail closed.
 */
export function resolveAppTrustedOrigin(input: {
  isPackaged: boolean;
  appScheme: string;
  devServerUrl: string;
}): string | null {
  if (input.isPackaged) {
    return extractOrigin(`${input.appScheme}://app/`);
  }
  return extractOrigin(input.devServerUrl);
}

/**
 * Installs a deny-by-default permission policy on an embedded browser webview
 * session, allowing only non-sensitive UX permissions (`fullscreen`,
 * `clipboard-sanitized-write`). Safe to call repeatedly on the same session.
 */
export function installBrowserWebviewSessionPermissions(
  targetSession: PermissionSessionLike,
): void {
  if (configuredSessionPolicies.get(targetSession) === "browser-webview") {
    return;
  }
  configuredSessionPolicies.set(targetSession, "browser-webview");

  targetSession.setPermissionCheckHandler((_webContents, permission) => {
    return BROWSER_WEBVIEW_ALLOWED_PERMISSIONS.has(permission);
  });
  targetSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(BROWSER_WEBVIEW_ALLOWED_PERMISSIONS.has(permission));
  });
  installSharedDeviceDenyHandlers(targetSession);
}

/**
 * Installs a fail-closed permission policy on the desktop app's own session so
 * only the trusted top-level Paseo UI frame can use microphone audio,
 * notifications, clipboard, and fullscreen while embedded subframes and device
 * APIs stay denied. Safe to call repeatedly on the same session.
 */
export function installAppSessionPermissions(
  targetSession: PermissionSessionLike,
  options: {
    trustedOrigin: string | null;
    externalProtocolPolicy?: Pick<ExternalProtocolPolicy, "authorize">;
    resolveParentWindow?: (webContents: WebContents) => BrowserWindow | null;
  },
): void {
  if (configuredSessionPolicies.get(targetSession) === "app") {
    return;
  }
  configuredSessionPolicies.set(targetSession, "app");

  targetSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (
      !isTrustedAppMainFrame({
        webContents,
        isMainFrame: details.isMainFrame,
        originCandidate: requestingOrigin || details.requestingUrl,
        trustedOrigin: options.trustedOrigin,
      })
    ) {
      return false;
    }
    if (permission === "media") {
      return details.mediaType === "audio";
    }
    return APP_ALLOWED_PERMISSIONS.has(permission);
  });

  targetSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const mediaDetails = details as { securityOrigin?: string; mediaTypes?: unknown };
    if (
      !isTrustedAppMainFrame({
        webContents,
        isMainFrame: details.isMainFrame,
        originCandidate: mediaDetails.securityOrigin || details.requestingUrl,
        trustedOrigin: options.trustedOrigin,
      })
    ) {
      callback(false);
      return;
    }
    if (permission === "media") {
      callback(isAudioOnlyMediaRequest(mediaDetails.mediaTypes));
      return;
    }
    if (permission === "openExternal") {
      const externalUrl =
        "externalURL" in details && typeof details.externalURL === "string"
          ? details.externalURL
          : undefined;
      if (!externalUrl || !options.externalProtocolPolicy) {
        callback(false);
        return;
      }
      const policy = options.externalProtocolPolicy;
      const parentWindow = options.resolveParentWindow?.(webContents) ?? null;
      const respond = callback;
      void (async () => {
        try {
          respond(await policy.authorize(externalUrl, { parentWindow }));
        } catch {
          respond(false);
        }
      })();
      return;
    }
    callback(APP_ALLOWED_PERMISSIONS.has(permission));
  });

  installSharedDeviceDenyHandlers(targetSession);
}
