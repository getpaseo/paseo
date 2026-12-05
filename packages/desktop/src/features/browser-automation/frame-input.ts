import type { ActionablePoint } from "./actionability.js";
import type { CdpCommandSender } from "./cdp-session-queue.js";
import { locateFrames, type FrameHost } from "./frame-sessions.js";
import {
  FRAME_GEOMETRY_FUNCTION,
  FRAME_OWNER_FUNCTIONS,
  framePath,
  inputRootLevel,
  isFrameGone,
  type ChildFrame,
  type FramePath,
  type ScriptFrame,
} from "./frames.js";

// Where trusted input goes: the frame path innermost first, the point in each of those frames'
// viewports, and the level whose CDP target takes the input.
export interface FrameInputTarget {
  frames: FramePath;
  framePoints: ActionablePoint[];
  inputRootLevel: number;
}

export interface FrameInputChannels {
  pageSession: CdpCommandSender;
  withFrameDebugSessions?: FrameHost["withFrameDebugSessions"];
}

export type FrameInputResult<T> = { ok: true; value: T } | { ok: false };

// Whether an out-of-process frame, rather than the page, takes the target's input.
export function isInputRootedInFrame(target: FrameInputTarget): boolean {
  return target.inputRootLevel < target.frames.length - 1;
}

// Sends input to the target that roots the frame's input, at its viewport coordinates. Fails when
// that frame's target or document no longer exists, which callers report as a stale ref.
//
// For an out-of-process root, `dispatch` runs while the tab's frame sessions are held, so the
// session lookup and the input cannot interleave with another command's on the same tab. Steps
// that must not interleave either (focusing the element first) belong inside `dispatch`.
export async function sendFrameInput<T>(
  input: FrameInputChannels,
  target: FrameInputTarget,
  dispatch: (send: CdpCommandSender, point: ActionablePoint) => Promise<T>,
): Promise<FrameInputResult<T>> {
  const level = target.inputRootLevel;
  const point = target.framePoints[level];
  if (!isInputRootedInFrame(target)) {
    return { ok: true, value: await dispatch(input.pageSession, point) };
  }
  if (!input.withFrameDebugSessions) {
    return { ok: false };
  }
  try {
    return await input.withFrameDebugSessions(async (sessions) => {
      const located = await locateFrames(sessions, [{ key: level, frame: target.frames[level] }]);
      const root = located.get(level);
      return root
        ? { ok: true as const, value: await dispatch(root.send, point) }
        : { ok: false as const };
    });
  } catch (error) {
    // The frame's session or document went away between the lookup and the input.
    if (isFrameGone(error)) {
      return { ok: false };
    }
    throw error;
  }
}

// Follows a main-frame viewport point down through each <iframe> whose content box it lands in,
// so input without a ref (a wheel at the viewport center) reaches the frame under the point. A
// point on an <iframe>'s border or padding stays with the document that draws them.
export async function resolveFrameInputTarget(input: {
  page: FrameHost;
  point: ActionablePoint;
}): Promise<FrameInputTarget> {
  if (input.page.getChildFrames().length === 0) {
    return { frames: [input.page], framePoints: [input.point], inputRootLevel: 0 };
  }
  await bindOwners(input.page);
  const childFrames = input.page.getChildFrames();
  const chain: ChildFrame[] = [];
  const points = [input.point];
  let frame: ScriptFrame = input.page;
  for (;;) {
    const hit = readFrameHit(await runOrNull(frame, buildFrameHitScript(points[0])));
    const child = hit ? childFrames.find((candidate) => candidate.id === hit.frameId) : undefined;
    if (!hit || !child || chain.includes(child)) {
      break;
    }
    chain.unshift(child);
    points.unshift(hit.point);
    frame = child;
  }
  return {
    frames: framePath(chain, input.page),
    framePoints: points,
    inputRootLevel: inputRootLevel(chain),
  };
}

// The frame that holds keyboard focus, found by following each document's focused <iframe> down
// from the main frame, so keys and text without a ref reach a focused out-of-process frame. Null
// when focus is on an <iframe> whose frame cannot be named, or a frame went away mid-walk: sending
// to the page then would type into the wrong document. Key input carries no point, so the points
// are zero.
export async function resolveFocusedFrameTarget(page: FrameHost): Promise<FrameInputTarget | null> {
  const chain: ChildFrame[] = [];
  if (page.getChildFrames().length > 0) {
    await bindOwners(page);
    const childFrames = page.getChildFrames();
    let frame: ScriptFrame = page;
    let frameId: number | null = null;
    for (;;) {
      const focus = await runOrNull(frame, FOCUSED_FRAME_SCRIPT);
      const child: ChildFrame | "none" | null =
        focus === "here"
          ? await focusedChildFrame(childFrames, frameId)
          : (childFrames.find((candidate) => candidate.id === focus) ?? null);
      if (child === "none") {
        break;
      }
      if (!child || chain.includes(child)) {
        return null;
      }
      chain.unshift(child);
      frame = child;
      frameId = child.id;
    }
  }
  return {
    frames: framePath(chain, page),
    framePoints: [...chain.map(() => ({ x: 0, y: 0 })), { x: 0, y: 0 }],
    inputRootLevel: inputRootLevel(chain),
  };
}

// A document whose focused element is the host of a closed shadow root cannot see the <iframe>
// inside it, so its own answer is checked against its child frames: the frame that holds focus,
// and each frame above it, report document.hasFocus(). "none" when no child does, null when more
// than one does.
async function focusedChildFrame(
  childFrames: ChildFrame[],
  parentId: number | null,
): Promise<ChildFrame | "none" | null> {
  const children = childFrames.filter((child) => child.parentId === parentId);
  const focused: ChildFrame[] = [];
  for (const child of children) {
    if ((await runOrNull(child, "document.hasFocus()")) === true) {
      focused.push(child);
    }
  }
  if (focused.length > 1) {
    return null;
  }
  return focused[0] ?? "none";
}

async function bindOwners(page: FrameHost): Promise<void> {
  await page.bindFrameOwners?.().catch(() => undefined);
}

async function runOrNull(frame: ScriptFrame, script: string): Promise<unknown> {
  try {
    return await frame.executeJavaScript(script);
  } catch (error) {
    if (isFrameGone(error)) {
      return null;
    }
    throw error;
  }
}

// "here" when this document holds focus itself, else the id of the frame its focused <iframe>
// hosts, or null when that frame has no recorded id. Focus inside open shadow roots is followed to
// the element that has it.
const FOCUSED_FRAME_SCRIPT = String.raw`(() => {
  ${FRAME_OWNER_FUNCTIONS}
  let active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active && ['IFRAME', 'FRAME'].includes(active.tagName) ? frameIdOf(active) : 'here';
})()`;

interface FrameHit {
  frameId: number;
  point: ActionablePoint;
}

function readFrameHit(value: unknown): FrameHit | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  const point = record.point as Record<string, unknown> | undefined;
  if (
    typeof record.frameId !== "number" ||
    typeof point?.x !== "number" ||
    typeof point.y !== "number"
  ) {
    return null;
  }
  return { frameId: record.frameId, point: { x: point.x, y: point.y } };
}

function buildFrameHitScript(point: ActionablePoint): string {
  return String.raw`(() => {
    ${FRAME_OWNER_FUNCTIONS}
    ${FRAME_GEOMETRY_FUNCTION}
    const point = ${JSON.stringify(point)};
    const frameElement = document.elementFromPoint(point.x, point.y);
    if (!frameElement || !['IFRAME', 'FRAME'].includes(frameElement.tagName)) return null;
    const frameId = frameIdOf(frameElement);
    const geometry = frameId === null ? null : frameGeometry(frameElement);
    if (!geometry) return null;
    const local = geometry.toChild(point);
    const inside =
      local.x >= 0 && local.y >= 0 && local.x < geometry.contentWidth && local.y < geometry.contentHeight;
    return inside ? { frameId, point: local } : null;
  })()`;
}
