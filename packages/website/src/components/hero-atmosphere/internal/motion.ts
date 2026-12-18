// Runs the Understory on the page: reads where the hero's content and the leaves are, feeds the
// cursor to the butterflies and sprays it reaches, and draws each frame. Nothing reacts to the
// cursor unless it is in the foliage itself; over the header, the headline column or the mockup it
// counts as away.
import {
  type Butterfly,
  type Perch,
  type Perches,
  type Pose,
  createButterfly,
  fitToLayout,
  restingPose,
  stepButterfly,
} from "./flight";
import { type Vec, clamp, vec } from "./geometry";
import { BUTTERFLY_RANGE, type Scene, type SceneButterfly, type Side } from "./scene";
import { type SwayingSpray, brushSprays, createSwayingSpray, settleSprays } from "./sway";
import { BUTTERFLY_VIEWBOX, type WingSide, projectWing } from "./wings";
import type { Zone } from "./zone";

/** Data attributes the scene view puts on its elements so the runtime can find them. */
export const UNDERSTORY_ATTR = {
  spray: "data-understory-spray",
  perch: "data-understory-perch",
  butterfly: "data-understory-butterfly",
  wing: "data-understory-wing",
  visible: "data-visible",
} as const;

/** Page content the butterflies stay clear of and the cursor is ignored over. */
export interface KeepClear {
  headline: HTMLElement;
  mockup: HTMLElement | null;
}

export interface UnderstoryOptions {
  /** False for reduced motion: the picture is drawn once, at rest, and nothing reacts. */
  animate: boolean;
}

/** Starts the scene inside `host`. Returns a function that stops it and removes its listeners. */
export function startUnderstory(
  host: HTMLElement,
  scene: Scene,
  keepClear: KeepClear,
  options: UnderstoryOptions,
): () => void {
  const stage = new Stage(host, scene, keepClear);
  const resizeObserver = new ResizeObserver(() => stage.relayout());
  resizeObserver.observe(host);
  resizeObserver.observe(keepClear.headline);
  if (keepClear.mockup) {
    resizeObserver.observe(keepClear.mockup);
  }
  // Webfonts change the headline's width once they arrive.
  const onFontsLoaded = () => stage.relayout();
  document.fonts.addEventListener("loadingdone", onFontsLoaded);
  const stopAnimation = options.animate ? animate(host, stage) : () => {};
  return () => {
    document.fonts.removeEventListener("loadingdone", onFontsLoaded);
    resizeObserver.disconnect();
    stopAnimation();
    stage.release();
  };
}

/** Pointer tracking and the frame loop. The loop sleeps while the hero is scrolled out of view. */
function animate(host: HTMLElement, stage: Stage): () => void {
  let client: Vec | null = null;
  let previous: Vec | null = null;
  const cursorVelocity = vec(0, 0);
  let frame = 0;
  let last = 0;

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType !== "touch") {
      client = vec(event.clientX, event.clientY);
    }
  };
  const onPointerAway = () => {
    client = null;
  };

  const tick = (now: number) => {
    const dt = clamp((now - last) / 1000, 0.001, 1 / 30);
    last = now;
    const k = 1 - Math.exp(-dt * 18);
    if (client && previous) {
      cursorVelocity.x += ((client.x - previous.x) / dt - cursorVelocity.x) * k;
      cursorVelocity.y += ((client.y - previous.y) / dt - cursorVelocity.y) * k;
    } else {
      cursorVelocity.x *= 1 - k;
      cursorVelocity.y *= 1 - k;
    }
    previous = client ? { ...client } : null;
    stage.step(dt, now / 1000, client, cursorVelocity);
    frame = requestAnimationFrame(tick);
  };
  const run = () => {
    if (!frame) {
      // The pointer kept moving while the loop slept; that motion is not a brush.
      previous = null;
      cursorVelocity.x = 0;
      cursorVelocity.y = 0;
      last = performance.now();
      frame = requestAnimationFrame(tick);
    }
  };
  const pause = () => {
    cancelAnimationFrame(frame);
    frame = 0;
  };

  const visibility = new IntersectionObserver(([entry]) => {
    if (entry?.isIntersecting) {
      run();
    } else {
      pause();
    }
  });
  visibility.observe(host);
  window.addEventListener("pointermove", onPointerMove, { passive: true });
  document.documentElement.addEventListener("pointerleave", onPointerAway);
  window.addEventListener("blur", onPointerAway);
  return () => {
    pause();
    visibility.disconnect();
    window.removeEventListener("pointermove", onPointerMove);
    document.documentElement.removeEventListener("pointerleave", onPointerAway);
    window.removeEventListener("blur", onPointerAway);
  };
}

/**
 * Space kept clear around the content, in px. The mockup sits in front of the scene, so the zones end
 * a wingspan above it and a butterfly never flies out of sight behind it.
 */
const CALM = {
  header: 88,
  headlineGap: 28,
  zoneGap: 44,
  mockupGap: 12,
  aboveMockup: 28,
} as const;
const MIN_ZONE = 90;

interface PerchElement extends Perch {
  side: Side;
  element: HTMLElement;
}

interface SprayElement {
  model: SwayingSpray;
  element: HTMLElement;
}

interface Flyer {
  model: Butterfly;
  side: Side;
  element: HTMLElement;
  wings: Record<WingSide, SVGPathElement[]>;
  /** Last drawn wing angles, so an unchanged wing is not redrawn. */
  drawn: Record<WingSide, number>;
  /** No room to fly on this side at the current width: hidden and still. */
  isGrounded: boolean;
}

/** The scene's elements and the page layout around them, in coordinates relative to the host. */
class Stage {
  private hostRect: DOMRect;
  private headline = { left: 0, right: 0 };
  private zones: Record<Side, Zone | null> = { left: null, right: null };
  private readonly perches: Record<Side, Perches>;
  private readonly sprays: SprayElement[];
  private readonly flyers: Flyer[];

  constructor(
    private readonly host: HTMLElement,
    scene: Scene,
    private readonly keepClear: KeepClear,
  ) {
    this.hostRect = host.getBoundingClientRect();
    const perches = this.collectPerches(scene);
    this.perches = {
      left: this.perchesOn("left", perches),
      right: this.perchesOn("right", perches),
    };
    this.sprays = this.collectSprays(scene);
    this.flyers = this.collectFlyers(scene, perches);
    this.relayout();
  }

  /** Measures the page again and puts each butterfly back on a leaf it may sit on. */
  relayout(): void {
    this.hostRect = this.host.getBoundingClientRect();
    this.measureHeadline();
    for (const spray of this.sprays) {
      spray.model.origin = this.relative(spray.element);
    }
    for (const flyer of this.flyers) {
      this.reseat(flyer);
      if (flyer.model.mode === "perch") {
        this.draw(flyer, restingPose(flyer.model));
      }
    }
  }

  /** Lets go of the elements: a spray stopped mid-swing returns to its resting tilt. */
  release(): void {
    for (const spray of this.sprays) {
      spray.element.style.transform = "";
    }
  }

  step(dt: number, time: number, client: Vec | null, cursorVelocity: Vec): void {
    this.hostRect = this.host.getBoundingClientRect();
    const cursor = client ? this.cursorInFoliage(client) : null;
    if (cursor && Math.abs(cursorVelocity.x) + Math.abs(cursorVelocity.y) > 4) {
      brushSprays(
        this.sprays.map((s) => s.model),
        cursor,
        cursorVelocity,
        dt,
      );
    }
    settleSprays(
      this.sprays.map((s) => s.model),
      dt,
    );
    for (const spray of this.sprays) {
      const { angle, isMoving } = spray.model;
      spray.element.style.transform = isMoving ? `rotate(${angle.toFixed(3)}deg)` : "";
    }
    for (const flyer of this.flyers) {
      const zone = this.zones[flyer.side];
      if (flyer.isGrounded || !zone) {
        continue;
      }
      const world = { dt, time, cursor, cursorVelocity, zone, perches: this.perches[flyer.side] };
      this.draw(flyer, stepButterfly(flyer.model, world));
    }
  }

  /** The cursor in host coordinates, or null when it is over the header or the page's content. */
  private cursorInFoliage(client: Vec): Vec | null {
    const x = client.x - this.hostRect.left;
    const y = client.y - this.hostRect.top;
    if (y < CALM.header) {
      return null;
    }
    if (x > this.headline.left - CALM.headlineGap && x < this.headline.right + CALM.headlineGap) {
      return null;
    }
    const mockup = this.keepClear.mockup?.getBoundingClientRect();
    const gap = CALM.mockupGap;
    const isOverMockup =
      mockup &&
      client.y > mockup.top - gap &&
      client.x > mockup.left - gap &&
      client.x < mockup.right + gap;
    return isOverMockup ? null : vec(x, y);
  }

  /** The headline's text extent and each side's zone, which ends short of the headline and the mockup. */
  private measureHeadline(): void {
    const range = document.createRange();
    range.selectNodeContents(this.keepClear.headline);
    const lines = Array.from(range.getClientRects()).filter((r) => r.width > 1);
    const width = this.host.clientWidth;
    this.headline = lines.length
      ? {
          left: Math.min(...lines.map((r) => r.left)) - this.hostRect.left,
          right: Math.max(...lines.map((r) => r.right)) - this.hostRect.left,
        }
      : { left: width / 2, right: width / 2 };
    const { edgeMin, edgeMax, top } = BUTTERFLY_RANGE;
    const mockup = this.keepClear.mockup?.getBoundingClientRect();
    const bottom = mockup
      ? Math.min(BUTTERFLY_RANGE.bottom, mockup.top - this.hostRect.top - CALM.aboveMockup)
      : BUTTERFLY_RANGE.bottom;
    const left = {
      x0: edgeMin,
      x1: Math.min(edgeMax, this.headline.left - CALM.zoneGap),
      y0: top,
      y1: bottom,
    };
    const right = {
      x0: Math.max(width - edgeMax, this.headline.right + CALM.zoneGap),
      x1: width - edgeMin,
      y0: top,
      y1: bottom,
    };
    this.zones = { left: roomy(left), right: roomy(right) };
  }

  private reseat(flyer: Flyer): void {
    const zone = this.zones[flyer.side];
    flyer.isGrounded = !zone || !fitToLayout(flyer.model, zone, this.perches[flyer.side]);
    flyer.element.toggleAttribute(UNDERSTORY_ATTR.visible, !flyer.isGrounded);
  }

  private draw(flyer: Flyer, pose: Pose): void {
    this.drawWing(flyer, "left", pose.wings[0]);
    this.drawWing(flyer, "right", pose.wings[1]);
    const { x, y, heading } = pose;
    flyer.element.style.transform = `translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,0) rotate(${heading.toFixed(2)}deg)`;
  }

  private drawWing(flyer: Flyer, side: WingSide, degrees: number): void {
    if (Math.abs(degrees - flyer.drawn[side]) < 0.004) {
      return;
    }
    flyer.drawn[side] = degrees;
    const paths = projectWing(degrees, side);
    flyer.wings[side].forEach((path, i) => {
      path.setAttribute("d", paths[i] ?? "");
    });
  }

  private relative(element: Element): Vec {
    const r = element.getBoundingClientRect();
    return vec(r.left - this.hostRect.left, r.top - this.hostRect.top);
  }

  private elements(attribute: string): HTMLElement[] {
    return Array.from(this.host.querySelectorAll<HTMLElement>(`[${attribute}]`));
  }

  private collectPerches(scene: Scene): PerchElement[] {
    const byId = new Map(scene.sprays.flatMap((s) => s.perches).map((p) => [p.id, p]));
    return this.elements(UNDERSTORY_ATTR.perch).flatMap((element) => {
      const perch = byId.get(element.getAttribute(UNDERSTORY_ATTR.perch) ?? "");
      return perch ? [{ id: perch.id, heading: perch.heading, side: perch.side, element }] : [];
    });
  }

  private perchesOn(side: Side, perches: PerchElement[]): Perches {
    const list = perches.filter((p) => p.side === side);
    const elements = new Map(list.map((p) => [p.id, p.element]));
    return {
      list,
      positionOf: (id) => {
        const element = elements.get(id);
        if (!element) {
          throw new Error(`No ${side} perch with id ${id}`);
        }
        return this.relative(element);
      },
    };
  }

  private collectSprays(scene: Scene): SprayElement[] {
    return this.elements(UNDERSTORY_ATTR.spray).flatMap((element) => {
      const hit = scene.sprays[Number(element.getAttribute(UNDERSTORY_ATTR.spray))]?.hit;
      return hit ? [{ model: createSwayingSpray(hit), element }] : [];
    });
  }

  private collectFlyers(scene: Scene, perches: PerchElement[]): Flyer[] {
    return this.elements(UNDERSTORY_ATTR.butterfly).flatMap((element, index) => {
      const spec = scene.butterflies[Number(element.getAttribute(UNDERSTORY_ATTR.butterfly))];
      const perch = perches.find((p) => p.id === spec?.perch);
      if (!spec || !perch) {
        return [];
      }
      const seat = openingSeat(spec);
      const at = this.relative(perch.element);
      const wings = (side: WingSide) =>
        Array.from(
          element.querySelectorAll<SVGPathElement>(`[${UNDERSTORY_ATTR.wing}="${side}"] path`),
        );
      const model = createButterfly({
        perch,
        position: vec(at.x + seat.x, at.y + seat.y),
        seat,
        heading: spec.heading,
        phase: 1.3 + index * 2.1,
        seed: 1.7 + index * 3.9,
      });
      const flyer: Flyer = {
        model,
        side: perch.side,
        element,
        wings: { left: wings("left"), right: wings("right") },
        drawn: { left: Number.NaN, right: Number.NaN },
        isGrounded: false,
      };
      return [flyer];
    });
  }
}

function roomy(zone: Zone): Zone | null {
  return zone.x1 - zone.x0 > MIN_ZONE && zone.y1 - zone.y0 > MIN_ZONE ? zone : null;
}

/**
 * The butterfly turns about its body. The approved picture placed it as if turned about the corner
 * of its box, a few px off the leaf point; this offset keeps that opening pose.
 */
function openingSeat(spec: SceneButterfly): Vec {
  const cx = spec.size / 2;
  const cy = (spec.size * BUTTERFLY_VIEWBOX.height) / BUTTERFLY_VIEWBOX.width / 2;
  const hr = (spec.heading * Math.PI) / 180;
  return vec(
    cx - (cx * Math.cos(hr) - cy * Math.sin(hr)),
    cy - (cx * Math.sin(hr) + cy * Math.cos(hr)),
  );
}
