import {
  FRAME_GEOMETRY_FUNCTION,
  FRAME_OWNER_FUNCTIONS,
  isFrameGone,
  type ScriptFrame,
} from "./frames.js";
import type { BrowserRefTarget } from "./snapshot-engine.js";

export interface ActionablePoint {
  x: number;
  y: number;
}

export interface ActionableTarget {
  point: ActionablePoint;
  rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

// `target` is in main-frame viewport coordinates. `framePoints` holds the same point in the
// viewport of each frame on the ref's frame path, innermost first.
// "unsupported" means a frame on the path is transformed in a way points cannot be mapped through.
export type ActionabilityResult =
  | { ok: true; target: ActionableTarget; framePoints: ActionablePoint[] }
  | { ok: false; reason: "stale_ref" | "timeout" | "unsupported"; detail?: string };

type ProjectionFailureReason = "stale_ref" | "obscured" | "unsupported";

type ProjectionResult =
  | { ok: true; target: ActionableTarget; framePoints: ActionablePoint[] }
  | { ok: false; reason: ProjectionFailureReason; detail: string };

type FrameProjectionResult =
  | { ok: true; target: ActionableTarget }
  | { ok: false; reason: ProjectionFailureReason; detail: string };

const DEFAULT_ACTIONABILITY_TIMEOUT_MS = 5_000;
const PROJECTION_RETRY_INTERVAL_MS = 25;

// Checks the element inside the frame that owns it, then maps its point through each ancestor
// <iframe> into main-frame viewport coordinates, scrolling ancestors and checking that each
// <iframe> is visible and uncovered on the way. Retries until the deadline while a frame is
// hidden or covered.
export async function waitForActionableTarget(input: {
  target: BrowserRefTarget;
  editable?: boolean;
  timeoutMs?: number;
}): Promise<ActionabilityResult> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_ACTIONABILITY_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const [owner, ...ancestors] = input.target.frames;
  let remainingMs = timeoutMs;
  for (;;) {
    const result = await runInFrame(
      owner,
      (value) => readActionabilityResult(value),
      () =>
        buildActionabilityScript({
          elementExpression: input.target.elementExpression,
          editable: input.editable === true,
          timeoutMs: remainingMs,
        }),
    );
    if (!result.ok || ancestors.length === 0) {
      return result;
    }
    const projected = await projectToMainFrame(input.target, result.target);
    if (projected.ok) {
      return projected;
    }
    if (projected.reason !== "obscured") {
      return { ok: false, reason: projected.reason, detail: projected.detail };
    }
    if (Date.now() >= deadline) {
      return { ok: false, reason: "timeout", detail: projected.detail };
    }
    await delay(PROJECTION_RETRY_INTERVAL_MS);
    remainingMs = Math.max(0, deadline - Date.now());
  }
}

// Each parent finds the <iframe> for its child by the child's frame id in its owner record, never
// by window.frames order, so removing a sibling frame cannot redirect the point to another frame.
async function projectToMainFrame(
  refTarget: BrowserRefTarget,
  target: ActionableTarget,
): Promise<ProjectionResult> {
  let projected = target;
  const framePoints = [target.point];
  for (let level = 0; level < refTarget.chain.length; level += 1) {
    const result = await runInFrame(refTarget.frames[level + 1], readProjectionResult, () =>
      buildProjectionScript({ frameId: refTarget.chain[level].id, target: projected }),
    );
    if (!result.ok) {
      return result;
    }
    projected = result.target;
    framePoints.push(projected.point);
  }
  return { ok: true, target: projected, framePoints };
}

// Runs a script in a frame; a frame that is gone yields a stale ref rather than an error.
async function runInFrame<T>(
  frame: ScriptFrame,
  read: (value: unknown) => T,
  script: () => string,
): Promise<T | { ok: false; reason: "stale_ref"; detail: string }> {
  try {
    return read(await frame.executeJavaScript(script()));
  } catch (error) {
    if (isFrameGone(error)) {
      return { ok: false, reason: "stale_ref", detail: "frame is gone" };
    }
    throw error;
  }
}

function readProjectionResult(value: unknown): FrameProjectionResult {
  if (!value || typeof value !== "object") {
    return { ok: false, reason: "stale_ref", detail: "frame did not answer" };
  }
  const record = value as Record<string, unknown>;
  if (record.ok === true && isActionableTarget(record.target)) {
    return { ok: true, target: record.target };
  }
  const detail = typeof record.detail === "string" ? record.detail : "not actionable";
  const reason =
    record.reason === "obscured" || record.reason === "unsupported" ? record.reason : "stale_ref";
  return { ok: false, reason, detail };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readActionabilityResult(value: unknown): ActionabilityResult {
  if (!value || typeof value !== "object") {
    return { ok: false, reason: "timeout" };
  }
  const record = value as Record<string, unknown>;
  if (record.ok === true && isActionableTarget(record.target)) {
    return { ok: true, target: record.target, framePoints: [record.target.point] };
  }
  if (record.ok === false) {
    const reason = record.reason;
    if (reason === "stale_ref" || reason === "timeout") {
      return {
        ok: false,
        reason,
        ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
      };
    }
  }
  return { ok: false, reason: "timeout" };
}

function isActionableTarget(value: unknown): value is ActionableTarget {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return isPoint(record.point) && isRect(record.rect);
}

function isPoint(value: unknown): value is ActionablePoint {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return isFiniteNumber(record.x) && isFiniteNumber(record.y);
}

function isRect(value: unknown): value is ActionableTarget["rect"] {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    isFiniteNumber(record.x) &&
    isFiniteNumber(record.y) &&
    isFiniteNumber(record.width) &&
    isFiniteNumber(record.height)
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function buildActionabilityScript(input: {
  elementExpression: string;
  editable: boolean;
  timeoutMs: number;
}): string {
  return String.raw`(async () => {
    const deadline = performance.now() + ${JSON.stringify(input.timeoutMs)};
    const requiresEditable = ${JSON.stringify(input.editable)};

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // Electron can suspend requestAnimationFrame while a guest is parked after
    // workspace LRU eviction even though the guest remains CDP-controllable.
    // Timed layout samples keep background browser automation live.
    const waitForLayout = () => sleep(16);
    const nearlyEqual = (a, b) => Math.abs(a - b) < 0.25;
    const sameRect = (a, b) =>
      nearlyEqual(a.x, b.x) &&
      nearlyEqual(a.y, b.y) &&
      nearlyEqual(a.width, b.width) &&
      nearlyEqual(a.height, b.height);
    const rectPayload = (rect) => ({
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    });
    const centerPoint = (rect) => ({
      x: Math.min(Math.max(rect.left + rect.width / 2, 0), Math.max(window.innerWidth - 1, 0)),
      y: Math.min(Math.max(rect.top + rect.height / 2, 0), Math.max(window.innerHeight - 1, 0)),
    });
    const isDisabled = (element) => {
      if (element.closest?.('[aria-disabled="true"]')) return true;
      if ('disabled' in element && element.disabled) return true;
      const fieldset = element.closest?.('fieldset[disabled]');
      return Boolean(fieldset);
    };
    const isEditable = (element) => {
      if (element.isContentEditable) return true;
      const tag = element.tagName?.toLowerCase();
      if (tag === 'textarea' || tag === 'select') return !element.readOnly && !isDisabled(element);
      if (tag !== 'input') return false;
      const type = (element.getAttribute('type') || 'text').toLowerCase();
      if (['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(type)) return false;
      return !element.readOnly && !isDisabled(element);
    };
    const isVisible = (element, rect) => {
      const style = getComputedStyle(element);
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        Number(style.opacity || '1') !== 0
      );
    };
    const hitTargetReceivesEvents = (element, point) => {
      const hit = document.elementFromPoint(point.x, point.y);
      return Boolean(hit && (hit === element || element.contains(hit)));
    };
    const resolveElement = () => (${input.elementExpression});

    let detail = 'not actionable';
    while (performance.now() <= deadline) {
      const element = resolveElement();
      if (!element || !element.isConnected) {
        return { ok: false, reason: 'stale_ref', detail: 'ref no longer resolves' };
      }

      const rect = element.getBoundingClientRect();
      if (!isVisible(element, rect)) {
        detail = 'not visible';
        await sleep(25);
        continue;
      }
      if (isDisabled(element)) {
        detail = 'disabled';
        await sleep(25);
        continue;
      }
      if (requiresEditable && !isEditable(element)) {
        detail = 'not editable';
        await sleep(25);
        continue;
      }

      element.scrollIntoView?.({ block: 'center', inline: 'center' });
      await waitForLayout();
      const firstRect = element.getBoundingClientRect();
      await waitForLayout();
      const secondRect = element.getBoundingClientRect();
      if (!sameRect(firstRect, secondRect)) {
        detail = 'moving';
        continue;
      }

      const point = centerPoint(secondRect);
      if (!hitTargetReceivesEvents(element, point)) {
        detail = 'covered';
        await sleep(25);
        continue;
      }

      return { ok: true, target: { point, rect: rectPayload(secondRect) } };
    }

    return { ok: false, reason: 'timeout', detail };
  })()`;
}

// Runs in a parent frame. Maps a point and rect from the child frame's viewport into this frame's
// viewport (see FRAME_GEOMETRY_FUNCTION), scrolls the <iframe> into view when the point falls
// outside, and requires the <iframe> and its ancestors to be visible and this frame's hit test to
// reach the <iframe>.
function buildProjectionScript(input: { frameId: number; target: ActionableTarget }): string {
  return String.raw`(() => {
    ${FRAME_OWNER_FUNCTIONS}
    ${FRAME_GEOMETRY_FUNCTION}
    const frameElement = frameOwnerFor(${JSON.stringify(input.frameId)});
    if (!frameElement) {
      return { ok: false, reason: 'stale_ref', detail: 'frame element is gone' };
    }
    const box = frameElement.getBoundingClientRect();
    const visible =
      box.width > 0 &&
      box.height > 0 &&
      (typeof frameElement.checkVisibility !== 'function' ||
        frameElement.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
          checkOpacity: true,
          checkVisibilityCSS: true,
        }));
    if (!visible) {
      return { ok: false, reason: 'obscured', detail: 'frame is not visible' };
    }
    const target = ${JSON.stringify(input.target)};
    const project = () => {
      const geometry = frameGeometry(frameElement);
      if (!geometry) return null;
      const { x, y, width, height } = target.rect;
      const corners = [
        geometry.toParent({ x, y }),
        geometry.toParent({ x: x + width, y }),
        geometry.toParent({ x, y: y + height }),
        geometry.toParent({ x: x + width, y: y + height }),
      ];
      const xs = corners.map((corner) => corner.x);
      const ys = corners.map((corner) => corner.y);
      return {
        point: geometry.toParent(target.point),
        rect: {
          x: Math.min(...xs),
          y: Math.min(...ys),
          width: Math.max(...xs) - Math.min(...xs),
          height: Math.max(...ys) - Math.min(...ys),
        },
      };
    };
    const inViewport = (point) =>
      point.x >= 0 && point.y >= 0 && point.x < window.innerWidth && point.y < window.innerHeight;
    let projected = project();
    if (!projected) {
      return { ok: false, reason: 'unsupported', detail: 'frame transform cannot be mapped' };
    }
    if (!inViewport(projected.point)) {
      frameElement.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      projected = project();
    }
    if (projected && !inViewport(projected.point)) {
      window.scrollBy(
        projected.point.x - window.innerWidth / 2,
        projected.point.y - window.innerHeight / 2,
      );
      projected = project();
    }
    if (!projected) {
      return { ok: false, reason: 'unsupported', detail: 'frame transform cannot be mapped' };
    }
    if (!inViewport(projected.point)) {
      return { ok: false, reason: 'obscured', detail: 'outside the viewport' };
    }
    if (document.elementFromPoint(projected.point.x, projected.point.y) !== frameElement) {
      return { ok: false, reason: 'obscured', detail: 'covered' };
    }
    return { ok: true, target: projected };
  })()`;
}
