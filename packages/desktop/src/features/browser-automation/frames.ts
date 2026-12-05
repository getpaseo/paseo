import type { CdpCommandSender } from "./cdp-session-queue.js";

export interface ScriptFrame {
  executeJavaScript(code: string): Promise<unknown>;
}

// A frame below the tab's main frame: same-origin, cross-origin, or out-of-process.
export interface ChildFrame extends ScriptFrame {
  // Stays the same across the frame's navigations. Its refs still go stale with the document,
  // because a new document has no ref runtime until the next snapshot.
  readonly id: number;
  // null when the parent is the tab's main frame.
  readonly parentId: number | null;
  // Renders in another process than its parent, so it is the root of its own input widget.
  readonly isOutOfProcess: boolean;
}

// A frame's executeJavaScript rejects with this when the frame itself was destroyed or detached,
// as opposed to the script failing in a live document. Callers report it as a stale ref.
export class FrameGoneError extends Error {
  public constructor(cause?: unknown) {
    super("The frame is gone", cause === undefined ? undefined : { cause });
    this.name = "FrameGoneError";
  }
}

export function isFrameGone(error: unknown): error is FrameGoneError {
  return error instanceof FrameGoneError;
}

// Chromium's CDP errors for a session, execution context, or remote object whose frame went away.
const TARGET_LOSS_ERRORS = [
  "No session with given id",
  "Session with given id not found",
  "Cannot find context with specified id",
  "Execution context was destroyed",
  "Could not find object with given id",
];

export function isTargetLossError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TARGET_LOSS_ERRORS.some((pattern) => message.includes(pattern));
}

// A frame and its ancestors up to the tab's main frame, innermost first, main frame last.
export type FramePath = [ScriptFrame, ...ScriptFrame[]];

export function framePath(chain: ChildFrame[], page: ScriptFrame): FramePath {
  const [innermost, ...ancestors] = chain;
  return innermost ? [innermost, ...ancestors, page] : [page];
}

// Chromium routes CDP pointer input sent to the page into an out-of-process frame only by
// hit-testing composited surfaces, which a parked or clipped guest does not have. Input for such
// a frame goes to its own CDP target instead, at that frame's viewport coordinates. This is the
// level in `chain` (innermost first) of the nearest frame that roots its own input, or
// chain.length when the main frame does.
export function inputRootLevel(chain: ChildFrame[]): number {
  const level = chain.findIndex((frame) => frame.isOutOfProcess);
  return level < 0 ? chain.length : level;
}

// Each document records the <iframe> element that owns each of its child frames here, in its main
// world, keyed by the child frame's id. The record is written over CDP from DOM.getFrameOwner (see
// bindFrameOwners), so it pairs an element with a frame through the browser's frame tree.
// window.frames indexes cannot do that: they shift when a sibling frame is added or removed
// between two reads.
export const FRAME_OWNERS_KEY = "__PASEO_BROWSER_FRAME_OWNERS__";

// Page-side lookups in that record.
export const FRAME_OWNER_FUNCTIONS = String.raw`
function frameOwnerFor(frameId) {
  const owners = window[${JSON.stringify(FRAME_OWNERS_KEY)}];
  const element = owners instanceof Map ? owners.get(frameId) : null;
  return element && element.isConnected && element.contentWindow ? element : null;
}
function frameIdOf(element) {
  const owners = window[${JSON.stringify(FRAME_OWNERS_KEY)}];
  if (!(owners instanceof Map)) return null;
  for (const [frameId, owner] of owners) {
    if (owner === element) return frameId;
  }
  return null;
}`;

// Page-side map between this document's viewport and the viewport of the frame an <iframe> hosts:
// through the element's border and padding and every 2D transform on it and its ancestors
// (`transform`, `rotate`, and `scale`, mirrored or not) and CSS `zoom`. Returns null for what it
// cannot map: 3D or perspective transforms, motion paths, and transforms that collapse the frame to
// a line.
//
// The linear part of the map is the product of each element's own linear transform, scaled by the
// element's effective zoom: computed lengths and the child's viewport stay in unzoomed CSS pixels,
// while the bounding rect is zoomed. The translation follows from the transformed border box's
// bounding rect, whose top-left corner is the smallest coordinate any transformed corner reaches.
export const FRAME_GEOMETRY_FUNCTION = String.raw`function frameGeometry(frameElement) {
  const ANGLE_UNITS = { deg: Math.PI / 180, rad: 1, grad: Math.PI / 200, turn: 2 * Math.PI };
  const IDENTITY = [1, 0, 0, 1];
  // [a, b, c, d] maps (x, y) to (a x + c y, b x + d y).
  const multiply = (m, n) => [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
  ];
  const rotation = (value) => {
    if (!value || value === 'none') return IDENTITY;
    const parts = value.trim().split(/\s+/);
    const match = /^(-?[\d.]+(?:e-?\d+)?)(deg|rad|grad|turn)$/.exec(parts[parts.length - 1]);
    const axis = parts.slice(0, -1).join(' ');
    if (!match || !(axis === '' || axis === 'z' || axis === '0 0 1')) return null;
    const angle = Number(match[1]) * ANGLE_UNITS[match[2]];
    return [Math.cos(angle), Math.sin(angle), -Math.sin(angle), Math.cos(angle)];
  };
  const scaling = (value) => {
    if (!value || value === 'none') return IDENTITY;
    const parts = value.trim().split(/\s+/).map(Number);
    if (parts.some((part) => !Number.isFinite(part))) return null;
    return [parts[0], 0, 0, parts.length > 1 ? parts[1] : parts[0]];
  };
  const matrix = (value) => {
    if (!value || value === 'none') return IDENTITY;
    const match = /^matrix(3d)?\((.*)\)$/.exec(value);
    if (!match) return null;
    const n = match[2].split(',').map(Number);
    if (n.some((part) => !Number.isFinite(part))) return null;
    if (!match[1]) return n.length === 6 ? [n[0], n[1], n[2], n[3]] : null;
    // A 3D matrix maps the page plane like a 2D one only without z, perspective, or w terms.
    const planar = n.length === 16 && [2, 3, 6, 7, 8, 9, 11, 14].every((i) => n[i] === 0) && n[15] === 1;
    return planar ? [n[0], n[1], n[4], n[5]] : null;
  };
  const ownLinear = (element) => {
    const style = getComputedStyle(element);
    if (style.offsetPath && style.offsetPath !== 'none') return null;
    const parts = [rotation(style.rotate), scaling(style.scale), matrix(style.transform)];
    return parts.some((part) => part === null) ? null : parts.reduce(multiply);
  };
  const composedParent = (element) =>
    element.assignedSlot || element.parentElement || (element.parentNode && element.parentNode.host) || null;

  let linear = IDENTITY;
  for (let element = frameElement; element; element = composedParent(element)) {
    const own = ownLinear(element);
    if (!own) return null;
    linear = multiply(own, linear);
  }
  const zoom = frameElement.currentCSSZoom || 1;
  const [a, b, c, d] = linear.map((value) => value * zoom);
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-6) return null;

  const style = getComputedStyle(frameElement);
  const px = (value) => parseFloat(value) || 0;
  const border = {
    left: px(style.borderLeftWidth),
    top: px(style.borderTopWidth),
    right: px(style.borderRightWidth),
    bottom: px(style.borderBottomWidth),
  };
  const padding = {
    left: px(style.paddingLeft),
    top: px(style.paddingTop),
    right: px(style.paddingRight),
    bottom: px(style.paddingBottom),
  };
  const isBorderBox = style.boxSizing === 'border-box';
  const width = px(style.width) + (isBorderBox ? 0 : padding.left + padding.right + border.left + border.right);
  const height = px(style.height) + (isBorderBox ? 0 : padding.top + padding.bottom + border.top + border.bottom);
  const corners = [[0, 0], [width, 0], [0, height], [width, height]].map(([x, y]) => [a * x + c * y, b * x + d * y]);
  const box = frameElement.getBoundingClientRect();
  const tx = box.left - Math.min(...corners.map((corner) => corner[0]));
  const ty = box.top - Math.min(...corners.map((corner) => corner[1]));
  const left = border.left + padding.left;
  const top = border.top + padding.top;
  return {
    contentWidth: width - left - border.right - padding.right,
    contentHeight: height - top - border.bottom - padding.bottom,
    toParent(point) {
      const x = left + point.x;
      const y = top + point.y;
      return { x: a * x + c * y + tx, y: b * x + d * y + ty };
    },
    toChild(point) {
      const dx = point.x - tx;
      const dy = point.y - ty;
      return { x: (d * dx - c * dy) / determinant - left, y: (a * dy - b * dx) / determinant - top };
    },
  };
}`;

export interface FrameExecutionContext {
  id: number;
  // The CDP frame id of the frame whose main world this is.
  frameId: string;
}

export interface FrameDebugSession {
  send: CdpCommandSender;
  // The main-world contexts of the frames this session's target renders, kept current while the
  // task runs: a context that is destroyed drops out.
  readonly contexts: ReadonlyArray<FrameExecutionContext>;
}
