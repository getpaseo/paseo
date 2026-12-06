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
const browserSessionPermissionResetters = new WeakMap<object, () => void>();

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

function resolveLoopbackRequestOrigin(
  webContents: WebContents | null,
  requestingUrl: string | undefined,
  isMainFrame: boolean,
): string | null {
  if (!webContents || webContents.isDestroyed() || !isMainFrame) {
    return null;
  }

  const origin = extractOrigin(requestingUrl);
  const isCurrentHttpsOrigin =
    origin !== null &&
    origin.startsWith("https://") &&
    origin === extractOrigin(webContents.getURL());

  return isCurrentHttpsOrigin ? origin : null;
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
 * Clears browser permission decisions and invalidates pending approvals for a session.
 */
export function clearBrowserSessionPermissions(targetSession: object): void {
  browserSessionPermissionResetters.get(targetSession)?.();
}

/**
 * Installs browser permissions with optional HTTPS-origin loopback prompts.
 * Loopback decisions last until the profile is cleared or Paseo quits.
 * Safe to call repeatedly on the same session.
 */
export function installBrowserWebviewSessionPermissions(
  targetSession: PermissionSessionLike,
  options?: {
    requestLoopbackAccess: (webContents: WebContents, origin: string) => boolean;
  },
): void {
  if (configuredSessionPolicies.get(targetSession) === "browser-webview") {
    return;
  }

  configuredSessionPolicies.set(targetSession, "browser-webview");
  let loopbackDecisions = new Map<string, boolean>();
  const requestLoopbackAccess = options?.requestLoopbackAccess;
  browserSessionPermissionResetters.set(targetSession, () => {
    loopbackDecisions = new Map();
  });

  function authorizeLoopbackAccess(
    webContents: WebContents | null,
    requestingUrl: string | undefined,
    isMainFrame: boolean,
  ): boolean {
    if (!webContents || !requestLoopbackAccess) {
      return false;
    }

    const origin = resolveLoopbackRequestOrigin(webContents, requestingUrl, isMainFrame);

    if (origin === null) {
      return false;
    }

    const decisions = loopbackDecisions;
    const decision = decisions.get(origin);

    if (decision !== undefined) {
      return decision;
    }

    // deny reentrant checks while the native dialog is open
    decisions.set(origin, false);

    try {
      const allowed = requestLoopbackAccess(webContents, origin);

      if (
        decisions !== loopbackDecisions ||
        resolveLoopbackRequestOrigin(webContents, requestingUrl, true) !== origin
      ) {
        decisions.delete(origin);
        return false;
      }

      decisions.set(origin, allowed);
      return allowed;
    } catch {
      decisions.delete(origin);
      return false;
    }
  }

  // electron cannot report "prompt"; sites may stop after a denied query without requesting access
  targetSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (permission === "loopback-network") {
      return authorizeLoopbackAccess(
        webContents,
        requestingOrigin || details.requestingUrl,
        details.isMainFrame,
      );
    }

    return BROWSER_WEBVIEW_ALLOWED_PERMISSIONS.has(permission);
  });
  targetSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (permission === "loopback-network") {
      callback(authorizeLoopbackAccess(webContents, details.requestingUrl, details.isMainFrame));
      return;
    }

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
