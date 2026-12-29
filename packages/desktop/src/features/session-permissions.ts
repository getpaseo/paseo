import type { BrowserWindow, Session, WebContents } from "electron";
import type { ExternalProtocolPolicy } from "./external-protocol-policy.js";
import {
  isPromptableBrowserPermission,
  type BrowserPermissionService,
} from "./browser-permissions-prompt.js";
import { parseBrowserPartition } from "./browser-partition.js";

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

export interface BrowserWebviewPermissionPromptTarget {
  hostWebContentsId: number;
  browserId: string;
}

export interface BrowserWebviewSessionPermissionOptions {
  partition: string;
  permissions?: Pick<BrowserPermissionService, "hasGrant" | "requestPermission">;
  /**
   * Resolves the host window that owns a guest webContents from the browser
   * registry. Returning null means the sender is not a registered browser
   * guest, so promptable permissions are denied without a prompt. When the
   * resolver is omitted, requests carry no host target, so the prompt
   * transport resolves them as block immediately; only previously persisted
   * grants pass permission checks.
   */
  resolvePromptTarget?: (
    webContents: WebContents | null,
  ) => BrowserWebviewPermissionPromptTarget | null;
}

/**
 * Installs a deny-by-default permission policy on an embedded browser webview
 * session, allowing only non-sensitive UX permissions (`fullscreen`,
 * `clipboard-sanitized-write`) up front. Sensitive promptable permissions
 * (media, geolocation, notifications, clipboard-read) delegate to the prompt
 * service when one is supplied: persisted grants pass checks silently, new
 * requests prompt the user, and everything else (including all device
 * permissions) stays denied. Without a service the policy is exactly the
 * old deny-sensitive behavior. Safe to call repeatedly on the same session.
 */
export function installBrowserWebviewSessionPermissions(
  targetSession: PermissionSessionLike,
  options?: BrowserWebviewSessionPermissionOptions,
): void {
  if (configuredSessionPolicies.get(targetSession) === "browser-webview") {
    return;
  }
  configuredSessionPolicies.set(targetSession, "browser-webview");

  const permissions =
    options &&
    options.permissions &&
    parseBrowserPartition(options.partition) !== null &&
    typeof options.partition === "string"
      ? options.permissions
      : null;
  const partition = options?.partition ?? "";
  const resolvePromptTarget = options?.resolvePromptTarget;

  targetSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (BROWSER_WEBVIEW_ALLOWED_PERMISSIONS.has(permission)) {
      return true;
    }
    if (!permissions || !isPromptableBrowserPermission(permission)) {
      return false;
    }
    if (resolvePromptTarget && resolvePromptTarget(webContents ?? null) === null) {
      return false;
    }
    // Media checks carry the requested sub-type as `mediaType` (audio/video);
    // a check without a known sub-type fails closed in the service and lets
    // the request handler prompt instead.
    const checkDetails = details as { mediaType?: unknown; mediaTypes?: unknown };
    let mediaTypes: string[] = [];
    if (Array.isArray(checkDetails.mediaTypes)) {
      mediaTypes = checkDetails.mediaTypes.filter(
        (type): type is string => typeof type === "string",
      );
    } else if (checkDetails.mediaType === "audio" || checkDetails.mediaType === "video") {
      mediaTypes = [checkDetails.mediaType];
    }
    return permissions.hasGrant({
      partition,
      origin: requestingOrigin || details.requestingUrl || "",
      permission,
      mediaTypes,
    });
  });
  targetSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (BROWSER_WEBVIEW_ALLOWED_PERMISSIONS.has(permission)) {
      callback(true);
      return;
    }
    if (!permissions || !isPromptableBrowserPermission(permission)) {
      callback(false);
      return;
    }
    const target = resolvePromptTarget ? resolvePromptTarget(webContents ?? null) : null;
    if (resolvePromptTarget && target === null) {
      callback(false);
      return;
    }
    const mediaDetails = details as { securityOrigin?: string; mediaTypes?: unknown };
    // Pass the requested media tokens through untouched; the permission
    // service normalizes them into grant sub-types (audio/video/screen).
    const mediaTypes = Array.isArray(mediaDetails.mediaTypes)
      ? mediaDetails.mediaTypes.filter((type): type is string => typeof type === "string")
      : [];
    const respond = callback;
    void permissions
      .requestPermission({
        partition,
        origin: mediaDetails.securityOrigin || details.requestingUrl || "",
        permission,
        browserId: target?.browserId ?? null,
        hostWebContentsId: target?.hostWebContentsId ?? null,
        mediaTypes,
      })
      .then(
        (granted) => respond(granted),
        () => respond(false),
      );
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
