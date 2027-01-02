import {
  getDesktopHost,
  type DesktopAttachedBrowserRegistration,
  type DesktopBrowserBridge,
} from "@/desktop/host";
import { useBrowserStore, type BrowserViewport } from "@/desktop/browser/store";
import { i18n } from "@/i18n/i18next";
import { WEB_SURFACE_PLANE } from "@/lib/web-surface-plane";
import {
  createDesktopBrowserHistoryRecorder,
  isRecordableBrowserHistoryUrl,
  type BrowserHistoryRecorder,
} from "./history-store";
import {
  DEFAULT_BROWSER_PROFILE_SLUG,
  isNamedBrowserProfileSlug,
  PASEO_BROWSER_DEFAULT_PARTITION,
  PASEO_BROWSER_NAMED_PROFILE_PREFIX,
} from "./profiles";

const RESIDENT_BROWSER_HOST_ID = "paseo-browser-resident-webviews";
const BROWSER_ID_ATTRIBUTE = "data-paseo-browser-id";
const BROWSER_SURFACE_ATTRIBUTE = "data-paseo-browser-surface";
const RESIDENT_VIEWPORT_WIDTH = 1280;
const RESIDENT_VIEWPORT_HEIGHT = 800;

const residentWebviewsByBrowserId = new Map<string, HTMLElement>();
const residentSurfacesByBrowserId = new Map<string, HTMLElement>();
const residentWebviewSizesByBrowserId = new Map<string, { width: number; height: number }>();
const presentedSurfaces = new WeakSet<HTMLElement>();
const pointerSuspensions = new Set<symbol>();

interface BrowserWebviewElement extends HTMLElement {
  src: string;
  getWebContentsId(): number;
  executeJavaScript(code: string): Promise<unknown>;
}

interface BrowserWebviewIdentity {
  partition: string;
  browserId: string;
  serverId: string;
  workspaceId: string;
}

export interface BrowserWebviewProfileHost {
  readonly profilePartition?: string;
  registerAttachedBrowser(input: DesktopAttachedBrowserRegistration): Promise<void>;
}

function isAttachedBrowserBridge(
  browser: DesktopBrowserBridge | undefined,
): browser is BrowserWebviewProfileHost {
  return browser !== undefined && typeof browser.registerAttachedBrowser === "function";
}

function getBrowserBridge(override?: BrowserWebviewProfileHost): BrowserWebviewProfileHost {
  if (override) {
    return override;
  }
  const browser = getDesktopHost()?.browser;
  if (!isAttachedBrowserBridge(browser)) {
    throw new Error("Electron browser profile bridge is unavailable");
  }
  return browser;
}

/** Derives the browser profile slug from an Electron session partition. */
export function browserProfileSlugFromPartition(partition: string | null | undefined): string {
  if (!partition || partition === PASEO_BROWSER_DEFAULT_PARTITION) {
    return DEFAULT_BROWSER_PROFILE_SLUG;
  }
  if (partition.startsWith(`persist:${PASEO_BROWSER_NAMED_PROFILE_PREFIX}`)) {
    const slug = partition.slice(`persist:${PASEO_BROWSER_NAMED_PROFILE_PREFIX}`.length);
    return isNamedBrowserProfileSlug(slug) ? slug : DEFAULT_BROWSER_PROFILE_SLUG;
  }
  const hostProfile = /-profile-([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(partition);
  if (hostProfile?.[1] && isNamedBrowserProfileSlug(hostProfile[1])) {
    return hostProfile[1];
  }
  return DEFAULT_BROWSER_PROFILE_SLUG;
}

interface BrowserWebviewTitleElement extends HTMLElement {
  getURL?: () => string;
  getTitle?: () => string;
}

/**
 * Records committed navigations for this webview into the per-profile history
 * store. Mirrors the Electron 44 webview events: `did-navigate` (url),
 * `did-navigate-in-page` (url, isMainFrame), and `page-title-updated` (title),
 * where the title may arrive after the navigation commits. Recording failures
 * are swallowed so they never break page navigation.
 */
const historyRecordingDetachByWebview = new WeakMap<HTMLElement, () => void>();

export function attachBrowserHistoryRecording(
  webview: HTMLElement,
  input: {
    partition?: string | null;
    recorder?: BrowserHistoryRecorder;
  },
): () => void {
  const element = webview as BrowserWebviewTitleElement;
  // Re-preparing the same element with a new partition/recorder replaces the
  // previous recording attachment instead of stacking duplicate listeners.
  historyRecordingDetachByWebview.get(element)?.();
  element.dataset.paseoHistoryRecording = "attached";
  // The profile slug derives only from the Electron session partition, never
  // from a renderer-supplied override; main re-validates it against the catalog.
  const profileSlug = browserProfileSlugFromPartition(input.partition);
  const recorder = input.recorder ?? createDesktopBrowserHistoryRecorder();
  let lastRecordedUrl: string | null = null;

  const handleNavigate = (event: Event) => {
    if ((event as Event & { isMainFrame?: unknown }).isMainFrame === false) {
      return;
    }
    const url =
      typeof (event as Event & { url?: unknown }).url === "string"
        ? ((event as Event & { url?: string }).url ?? "")
        : (element.getURL?.() ?? element.getAttribute("src") ?? "");
    if (!isRecordableBrowserHistoryUrl(url)) {
      lastRecordedUrl = null;
      return;
    }
    lastRecordedUrl = url;
    let title = "";
    try {
      title = element.getTitle?.() ?? "";
    } catch {
      title = "";
    }
    void recorder.record({ profileSlug, url, title }).catch(() => undefined);
  };
  const handleTitleUpdated = (event: Event) => {
    const title =
      typeof (event as Event & { title?: unknown }).title === "string"
        ? ((event as Event & { title?: string }).title ?? "")
        : "";
    if (!title) {
      return;
    }
    const currentUrl = element.getURL?.() ?? element.getAttribute("src") ?? "";
    const url = currentUrl || lastRecordedUrl || "";
    if (!isRecordableBrowserHistoryUrl(url)) {
      lastRecordedUrl = null;
      return;
    }
    void recorder.updateTitle({ profileSlug, url, title }).catch(() => undefined);
  };

  element.addEventListener("did-navigate", handleNavigate);
  element.addEventListener("did-navigate-in-page", handleNavigate);
  element.addEventListener("page-title-updated", handleTitleUpdated);
  const detach = () => {
    element.removeEventListener("did-navigate", handleNavigate);
    element.removeEventListener("did-navigate-in-page", handleNavigate);
    element.removeEventListener("page-title-updated", handleTitleUpdated);
    if (historyRecordingDetachByWebview.get(element) === detach) {
      historyRecordingDetachByWebview.delete(element);
    }
    delete element.dataset.paseoHistoryRecording;
  };
  historyRecordingDetachByWebview.set(element, detach);
  return detach;
}

function registerBrowserWhenAttached(
  webview: BrowserWebviewElement,
  identity: BrowserWebviewIdentity,
  browser: BrowserWebviewProfileHost,
): void {
  // Reparenting a webview can replace its guest WebContents without replacing
  // this DOM element, so every attachment needs a fresh main-process registration.
  let attachment = 0;
  webview.addEventListener("did-attach", () => {
    const current = ++attachment;
    const isCurrent = () => webview.isConnected && current === attachment;
    delete webview.dataset.registeredPartition;
    const register = async () => {
      // Electron dispatches did-attach before publishing the guest ID on the renderer element.
      // A slow first document need never become ready for the guest to be usable by ID.
      const deadline = Date.now() + 5000;
      while (isCurrent()) {
        const webContentsId = attachedGuestId(webview);
        if (webContentsId === null) {
          if (Date.now() >= deadline) throw new Error("Missing attached guest ID");
          await new Promise((resolve) => setTimeout(resolve, 16));
          continue;
        }
        await browser.registerAttachedBrowser({
          partition: identity.partition,
          browserId: identity.browserId,
          serverId: identity.serverId,
          workspaceId: identity.workspaceId,
          webContentsId,
        });
        if (isCurrent()) {
          webview.dataset.registeredPartition = identity.partition;
          webview.dispatchEvent(new Event("paseo-profile-registered"));
        }
        return;
      }
    };
    void register().catch((error) => {
      if (!isCurrent()) return;
      useBrowserStore.getState().updateBrowser(identity.browserId, {
        lastError: i18n.t("workspace.browser.profiles.attachFailed"),
      });
      console.error("[browser-webview] attached registration failed", error);
    });
  });
}

function trimNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readDocument(): Document | null {
  return typeof document === "undefined" ? null : document;
}

function applyResidentHostParkingStyle(host: HTMLElement): void {
  // The host is permanent. Individual browser surfaces switch between their
  // pane bounds and the proven paintable 1x1 parking geometry.
  host.removeAttribute("aria-hidden");
  host.style.position = "fixed";
  host.style.left = "0";
  host.style.top = "0";
  host.style.width = "100vw";
  host.style.height = "100vh";
  host.style.overflow = "visible";
  host.style.opacity = "1";
  host.style.pointerEvents = "none";
  host.style.display = "block";
  host.style.zIndex = String(WEB_SURFACE_PLANE.browser);
  host.style.clipPath = "";
  host.style.visibility = "visible";
  host.style.transform = "";
}

function applySurfacePointerEvents(surface: HTMLElement): void {
  surface.style.pointerEvents =
    presentedSurfaces.has(surface) && pointerSuspensions.size === 0 ? "auto" : "none";
}

function applyAllSurfacePointerEvents(): void {
  for (const surface of residentSurfacesByBrowserId.values()) {
    applySurfacePointerEvents(surface);
  }
}

/**
 * A browser page runs out of process and takes the pointer events over it. An app drag that
 * crosses browser surfaces holds them off until it calls the returned release.
 */
export function suspendBrowserSurfacePointerEvents(): () => void {
  const suspension = Symbol();
  pointerSuspensions.add(suspension);
  applyAllSurfacePointerEvents();
  return () => {
    pointerSuspensions.delete(suspension);
    applyAllSurfacePointerEvents();
  };
}

function applyParkedBrowserSurfaceStyle(surface: HTMLElement): void {
  surface.setAttribute("aria-hidden", "true");
  surface.setAttribute("inert", "");
  surface.setAttribute("tabindex", "-1");
  surface.style.position = "fixed";
  surface.style.left = "0";
  surface.style.top = "0";
  surface.style.width = "1px";
  surface.style.height = "1px";
  surface.style.overflow = "hidden";
  surface.style.opacity = "1";
  presentedSurfaces.delete(surface);
  applySurfacePointerEvents(surface);
  surface.style.display = "block";
  surface.style.visibility = "visible";
  surface.style.transform = "";
}

function getBrowserSurface(browserId: string, ownerDocument: Document): HTMLElement {
  const existing = residentSurfacesByBrowserId.get(browserId);
  if (existing?.isConnected) {
    return existing;
  }
  const surface = ownerDocument.createElement("div");
  surface.setAttribute(BROWSER_SURFACE_ATTRIBUTE, browserId);
  applyParkedBrowserSurfaceStyle(surface);
  getResidentBrowserHost(ownerDocument).appendChild(surface);
  residentSurfacesByBrowserId.set(browserId, surface);
  return surface;
}

function getResidentBrowserHost(ownerDocument: Document): HTMLElement {
  const existing = ownerDocument.getElementById(RESIDENT_BROWSER_HOST_ID);
  if (existing) {
    applyResidentHostParkingStyle(existing);
    return existing;
  }

  const host = ownerDocument.createElement("div");
  host.id = RESIDENT_BROWSER_HOST_ID;
  applyResidentHostParkingStyle(host);
  ownerDocument.body.appendChild(host);
  return host;
}

function findBrowserWebview(browserId: string, ownerDocument: Document): HTMLElement | null {
  for (const element of ownerDocument.querySelectorAll(`[${BROWSER_ID_ATTRIBUTE}]`)) {
    if (!(element instanceof HTMLElement)) {
      continue;
    }
    if (element.getAttribute(BROWSER_ID_ATTRIBUTE) === browserId) {
      return element;
    }
  }
  return null;
}

function dimensionsForBrowser(browserId: string | null): { width: number; height: number } {
  if (!browserId) {
    return { width: RESIDENT_VIEWPORT_WIDTH, height: RESIDENT_VIEWPORT_HEIGHT };
  }
  return (
    residentWebviewSizesByBrowserId.get(browserId) ?? {
      width: RESIDENT_VIEWPORT_WIDTH,
      height: RESIDENT_VIEWPORT_HEIGHT,
    }
  );
}

function applyResidentWebviewStyle(webview: HTMLElement, browserId: string | null): void {
  const dimensions = dimensionsForBrowser(browserId);
  webview.style.display = "inline-flex";
  webview.style.flex = "0 0 auto";
  webview.style.width = `${dimensions.width}px`;
  webview.style.height = `${dimensions.height}px`;
  webview.style.border = "0";
  webview.style.background = "transparent";
  webview.style.position = "absolute";
  webview.style.left = "0";
  webview.style.top = "0";
  webview.style.marginTop = "0";
  webview.style.zIndex = "0";
}

function clearResidentWebviewParkingStyle(webview: HTMLElement): void {
  webview.style.position = "";
  webview.style.left = "";
  webview.style.top = "";
  webview.style.marginTop = "";
  webview.style.zIndex = "";
}

export function rememberBrowserWebviewSize(input: {
  browserId: string;
  width: number;
  height: number;
}): { width: number; height: number } | null {
  const browserId = trimNonEmpty(input.browserId);
  if (!browserId || input.width <= 0 || input.height <= 0) {
    return null;
  }
  const dimensions = {
    width: Math.max(1, Math.round(input.width)),
    height: Math.max(1, Math.round(input.height)),
  };
  residentWebviewSizesByBrowserId.set(browserId, dimensions);
  return dimensions;
}

function applyBrowserWebviewDimensions(
  webview: HTMLElement,
  dimensions: { width: number; height: number },
): void {
  webview.style.display = "flex";
  webview.style.border = "0";
  webview.style.background = "transparent";
  webview.style.flex = "0 0 auto";
  webview.style.width = `${Math.max(1, Math.round(dimensions.width))}px`;
  webview.style.height = `${Math.max(1, Math.round(dimensions.height))}px`;
}

export function applyInactiveBrowserWebviewViewport(
  browserId: string,
  webview: HTMLElement,
  viewport: BrowserViewport,
): void {
  if (viewport.mode === "fixed") {
    rememberBrowserWebviewSize({ browserId, width: viewport.width, height: viewport.height });
  }
  applyResidentWebviewStyle(webview, trimNonEmpty(browserId));
}

export function presentBrowserWebview(
  browserId: string,
  webview: HTMLElement,
  anchor: HTMLElement,
  clip: HTMLElement,
  viewport: BrowserViewport,
): void {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return;
  }
  const ownerDocument = readDocument();
  if (!ownerDocument) {
    return;
  }
  const surface = getBrowserSurface(normalizedBrowserId, ownerDocument);
  if (webview.parentElement !== surface) {
    surface.appendChild(webview);
  }
  const anchorBounds = anchor.getBoundingClientRect();
  const clipBounds = clip.getBoundingClientRect();
  const left = Math.max(anchorBounds.left, clipBounds.left);
  const top = Math.max(anchorBounds.top, clipBounds.top);
  const right = Math.min(
    anchorBounds.left + anchorBounds.width,
    clipBounds.left + clipBounds.width,
  );
  const bottom = Math.min(
    anchorBounds.top + anchorBounds.height,
    clipBounds.top + clipBounds.height,
  );
  const surfaceLeft = Math.ceil(left);
  const surfaceTop = Math.ceil(top);
  const surfaceRight = Math.floor(right);
  const surfaceBottom = Math.floor(bottom);
  const hasVisibleArea = surfaceRight > surfaceLeft && surfaceBottom > surfaceTop;
  surface.setAttribute("aria-hidden", "false");
  surface.removeAttribute("inert");
  surface.removeAttribute("tabindex");
  surface.style.position = "fixed";
  surface.style.left = `${surfaceLeft}px`;
  surface.style.top = `${surfaceTop}px`;
  surface.style.width = `${Math.max(0, surfaceRight - surfaceLeft)}px`;
  surface.style.height = `${Math.max(0, surfaceBottom - surfaceTop)}px`;
  surface.style.overflow = "hidden";
  surface.style.opacity = "1";
  if (hasVisibleArea) {
    presentedSurfaces.add(surface);
  } else {
    presentedSurfaces.delete(surface);
  }
  applySurfacePointerEvents(surface);
  surface.style.display = "flex";
  surface.style.visibility = "visible";
  clearResidentWebviewParkingStyle(webview);
  applyBrowserWebviewDimensions(
    webview,
    viewport.mode === "responsive"
      ? { width: anchorBounds.width, height: anchorBounds.height }
      : viewport,
  );
  webview.style.position = "absolute";
  webview.style.left = `${Math.round(anchorBounds.left - surfaceLeft)}px`;
  webview.style.top = `${Math.round(anchorBounds.top - surfaceTop)}px`;
}

export function prepareBrowserWebview(
  webview: HTMLElement,
  input: {
    browserId: string;
    serverId: string;
    workspaceId: string;
    initialUrl?: string | null;
    partition?: string;
    historyRecorder?: BrowserHistoryRecorder;
    profileHost?: BrowserWebviewProfileHost;
  },
): void {
  const browser = getBrowserBridge(input.profileHost);
  const targetPartition = input.partition ?? browser.profilePartition ?? "persist:paseo-browser";
  webview.setAttribute(BROWSER_ID_ATTRIBUTE, input.browserId);
  webview.setAttribute("partition", targetPartition);
  webview.setAttribute("allowpopups", "true");
  webview.setAttribute("spellcheck", "false");
  webview.setAttribute("autosize", "on");
  // Electron appends app-identifying tokens that some sites reject. Set this before
  // navigation; internal webviews (such as login) do not use this browser helper.
  webview.setAttribute(
    "useragent",
    navigator.userAgent.replace(/\s+(?:Paseo|Electron)\/[\d.]+/g, ""),
  );
  if (input.initialUrl) {
    (webview as BrowserWebviewElement).src = input.initialUrl;
  }
  registerBrowserWhenAttached(
    webview as BrowserWebviewElement,
    {
      partition: targetPartition,
      browserId: input.browserId,
      serverId: input.serverId,
      workspaceId: input.workspaceId,
    },
    browser,
  );
  attachBrowserHistoryRecording(webview, {
    partition: targetPartition,
    recorder: input.historyRecorder,
  });
}

export function getResidentBrowserWebviewPartition(webview: HTMLElement): string | null {
  return trimNonEmpty(webview.getAttribute("partition"));
}

export function ensureResidentBrowserWebview(input: {
  browserId: string;
  serverId: string;
  workspaceId: string;
  url: string;
  partition?: string;
  historyRecorder?: BrowserHistoryRecorder;
  profileHost?: BrowserWebviewProfileHost;
}): HTMLElement | null {
  const browserId = trimNonEmpty(input.browserId);
  if (!browserId) {
    return null;
  }
  const ownerDocument = readDocument();
  if (!ownerDocument) {
    return null;
  }

  const browser = getBrowserBridge(input.profileHost);
  const desiredPartition = input.partition ?? browser.profilePartition ?? "persist:paseo-browser";

  const resident = residentWebviewsByBrowserId.get(browserId) ?? null;
  if (resident?.isConnected) {
    if (getResidentBrowserWebviewPartition(resident) === desiredPartition) {
      releaseResidentBrowserWebview(browserId, resident);
      return resident;
    }
    removeResidentBrowserWebview(browserId);
  }

  const existing = findBrowserWebview(browserId, ownerDocument);
  if (existing) {
    if (getResidentBrowserWebviewPartition(existing) === desiredPartition) {
      if (existing.parentElement?.id === RESIDENT_BROWSER_HOST_ID) {
        releaseResidentBrowserWebview(browserId, existing);
      }
      return existing;
    }
    existing.remove();
  }

  const webview = ownerDocument.createElement("webview") as BrowserWebviewElement;
  prepareBrowserWebview(webview, {
    browserId,
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    initialUrl: input.url,
    partition: desiredPartition,
    historyRecorder: input.historyRecorder,
    profileHost: browser,
  });
  releaseResidentBrowserWebview(browserId, webview);
  return webview;
}

export function getResidentBrowserWebview(browserId: string): HTMLElement | null {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return null;
  }
  const resident = residentWebviewsByBrowserId.get(normalizedBrowserId) ?? null;
  if (resident?.isConnected) {
    return resident;
  }
  const ownerDocument = readDocument();
  return ownerDocument ? findBrowserWebview(normalizedBrowserId, ownerDocument) : null;
}

export function takeResidentBrowserWebview(browserId: string): HTMLElement | null {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return null;
  }

  const webview = residentWebviewsByBrowserId.get(normalizedBrowserId) ?? null;
  if (!webview) {
    return null;
  }

  return webview;
}

export function releaseResidentBrowserWebview(browserId: string, webview: HTMLElement): void {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    webview.remove();
    return;
  }
  const ownerDocument = readDocument();
  if (!ownerDocument) {
    return;
  }

  residentWebviewsByBrowserId.set(normalizedBrowserId, webview);
  applyResidentWebviewStyle(webview, normalizedBrowserId);
  const surface = getBrowserSurface(normalizedBrowserId, ownerDocument);
  applyParkedBrowserSurfaceStyle(surface);
  if (webview.parentElement !== surface) {
    surface.appendChild(webview);
  }
}

export function resizeResidentBrowserWebview(input: {
  browserId: string;
  width: number;
  height: number;
}): { width: number; height: number } | null {
  const normalizedBrowserId = trimNonEmpty(input.browserId);
  if (!normalizedBrowserId) {
    return null;
  }
  const dimensions = rememberBrowserWebviewSize(input);
  if (!dimensions) {
    return null;
  }

  const ownerDocument = readDocument();
  const webview = ownerDocument ? findBrowserWebview(normalizedBrowserId, ownerDocument) : null;
  if (webview) {
    applyBrowserWebviewDimensions(webview, dimensions);
  }

  return dimensions;
}

export function removeResidentBrowserWebview(browserId: string): void {
  const normalizedBrowserId = trimNonEmpty(browserId);
  if (!normalizedBrowserId) {
    return;
  }

  const resident = residentWebviewsByBrowserId.get(normalizedBrowserId) ?? null;
  const surface = residentSurfacesByBrowserId.get(normalizedBrowserId) ?? null;
  residentWebviewsByBrowserId.delete(normalizedBrowserId);
  residentSurfacesByBrowserId.delete(normalizedBrowserId);
  residentWebviewSizesByBrowserId.delete(normalizedBrowserId);
  resident?.remove();
  surface?.remove();
}

export function clearResidentBrowserWebviewsForTests(): void {
  for (const webview of residentWebviewsByBrowserId.values()) {
    webview.remove();
  }
  residentWebviewsByBrowserId.clear();
  residentSurfacesByBrowserId.clear();
  residentWebviewSizesByBrowserId.clear();
  readDocument()?.getElementById(RESIDENT_BROWSER_HOST_ID)?.remove();
}

function hasGuestApi(element: HTMLElement): element is BrowserWebviewElement {
  return (
    "getWebContentsId" in element &&
    typeof element.getWebContentsId === "function" &&
    "executeJavaScript" in element &&
    typeof element.executeJavaScript === "function"
  );
}

function attachedGuestId(webview: BrowserWebviewElement): number | null {
  try {
    const id = webview.getWebContentsId();
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch (error) {
    // Electron exposes no error code for a webview awaiting its guest.
    if (
      typeof error === "object" &&
      error !== null &&
      "message" in error &&
      error.message ===
        "The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called."
    )
      return null;
    throw error;
  }
}

async function guestViewportMatches(browserId: string, matches: string): Promise<boolean> {
  const webview = getResidentBrowserWebview(browserId);
  if (!webview || !hasGuestApi(webview)) return false;
  const id = attachedGuestId(webview);
  if (id === null) return false;
  const matched = await webview.executeJavaScript(matches);
  return (
    matched === true &&
    webview === getResidentBrowserWebview(browserId) &&
    attachedGuestId(webview) === id
  );
}

export async function waitForGuestViewport(
  browserId: string,
  dimensions: { width: number; height: number },
): Promise<boolean> {
  if (!getResidentBrowserWebview(browserId)) return true;

  // Electron can defer evaluation until loading stops. Bound even the first read.
  const timeoutMs = 5000;
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const matches = `window.innerWidth === ${dimensions.width} && window.innerHeight === ${dimensions.height}`;
  try {
    while (Date.now() < deadline) {
      const matched = await Promise.race([guestViewportMatches(browserId, matches), timeout]);
      if (Date.now() >= deadline) return false;
      if (matched) return true;
      await Promise.race([new Promise((resolve) => setTimeout(resolve, 16)), timeout]);
    }
    return false;
  } finally {
    clearTimeout(timer);
  }
}
