// How a butterfly behaves. Perched, it breathes and ignores everything but a cursor that reaches it.
// Chased, it dodges for as long as the cursor follows, banking off the edges of its own zone and
// never leaving it. Left alone, it settles on a nearby leaf. The model is plain state and numbers:
// the caller supplies the zone, the perches and the cursor, and draws the pose it returns.
import { type Vec, clamp, turnTo, vec } from "./geometry";
import { WING_ANGLES, breathingAngle } from "./wings";
import { type Zone, pullInside, zoneDistance, zoneNormal } from "./zone";

export interface Perch {
  id: string;
  /** Heading, in degrees, that sits along the leaf. */
  heading: number;
}

/** The perches on this butterfly's side and where each one is right now. */
export interface Perches {
  list: readonly Perch[];
  /** Where the perch with this id is now. Every perch in `list` has a position. */
  positionOf(id: string): Vec;
}

export interface Surroundings {
  /** Seconds since the last step. */
  dt: number;
  /** Seconds on a steady clock. */
  time: number;
  /** Null when the cursor is away or over the page's content. */
  cursor: Vec | null;
  cursorVelocity: Vec;
  zone: Zone;
  perches: Perches;
}

export interface Pose {
  x: number;
  y: number;
  /** Degrees; 0 heads up the page. */
  heading: number;
  /** Degrees above flat for the left and the right wing. */
  wings: [number, number];
}

type Mode = "perch" | "flee" | "land";

export interface Butterfly {
  mode: Mode;
  perch: Perch;
  position: Vec;
  /** Offset from the perch point while sitting on it. */
  seat: Vec;
  velocity: Vec;
  heading: number;
  headingRate: number;
  /** Turning rate of the flight path while dodging, in radians per second. */
  swerve: number;
  /** Heading to settle on at the perch; null until close enough to choose. */
  restHeading: number | null;
  /** Smoothed turning rate, for banking. */
  turn: number;
  /** Wingbeat phase in radians and frequency in Hz. */
  phase: number;
  frequency: number;
  /** Seconds the cursor has stayed out of reach while fleeing. */
  calm: number;
  /** Per-butterfly offset that keeps two butterflies out of step. */
  seed: number;
  /** 0 perched … 1 in full flight. */
  lift: number;
}

const WAKE = 76;
const SAFE = 178;
const ABORT = 98;
const WALL = 5;
const DEGREES = 180 / Math.PI;

/** Whether a butterfly may sit on a perch at this position. */
function isPerchInZone(zone: Zone, at: Vec): boolean {
  return zoneDistance(zone, at.x, at.y) <= -9;
}

/** The closest point along the segment from a to b to point c. */
function passDistance(a: Vec, b: Vec, c: Vec): number {
  const ex = b.x - a.x;
  const ey = b.y - a.y;
  const length2 = ex * ex + ey * ey || 1;
  const t = clamp(((c.x - a.x) * ex + (c.y - a.y) * ey) / length2, 0, 1);
  return Math.hypot(a.x + ex * t - c.x, a.y + ey * t - c.y);
}

/** Where a butterfly starts: sitting on `perch`, offset from its tip by `seat`. */
export interface ButterflyOptions {
  perch: Perch;
  position: Vec;
  seat: Vec;
  heading: number;
  /** Offset into the breathing cycle, so two butterflies do not breathe in step. */
  phase: number;
  /** Varies the flutter between butterflies. */
  seed: number;
}

export function createButterfly(options: ButterflyOptions): Butterfly {
  return {
    mode: "perch",
    perch: options.perch,
    position: { ...options.position },
    seat: options.seat,
    velocity: vec(0, 0),
    heading: options.heading,
    headingRate: 0,
    swerve: 0,
    restHeading: null,
    turn: 0,
    phase: options.phase,
    frequency: 0.16,
    calm: 0,
    seed: options.seed,
    lift: 0,
  };
}

/** The pose for a butterfly that is not moving: where it sits, wings at rest. */
export function restingPose(b: Butterfly): Pose {
  return {
    x: b.position.x,
    y: b.position.y,
    heading: b.heading,
    wings: [WING_ANGLES.rest, WING_ANGLES.rest],
  };
}

/**
 * Fits the butterfly to a new page layout. A sitting butterfly moves with its leaf, or to the
 * nearest leaf when its own has left the zone. A landing butterfly whose leaf left the zone heads
 * for the nearest one instead. A flying one needs nothing: its zone keeps it inside. Returns false
 * when no leaf is left in the zone.
 */
export function fitToLayout(b: Butterfly, zone: Zone, perches: Perches): boolean {
  const nearest = nearestPerch(perches, zone, b.position);
  if (!nearest) {
    return false;
  }
  const keepsLeaf = isPerchInZone(zone, perches.positionOf(b.perch.id));
  if (b.mode === "perch") {
    sitOn(b, keepsLeaf ? b.perch : nearest, perches);
  } else if (b.mode === "land" && !keepsLeaf) {
    b.perch = nearest;
    b.seat = vec(0, 0);
    b.restHeading = null;
  }
  return true;
}

/** Puts the butterfly straight onto a perch, keeping its seat when the perch is its own. */
function sitOn(b: Butterfly, perch: Perch, perches: Perches): void {
  if (perch.id !== b.perch.id) {
    b.perch = perch;
    b.seat = vec(0, 0);
  }
  const at = perches.positionOf(perch.id);
  b.position = vec(at.x + b.seat.x, at.y + b.seat.y);
  b.velocity = vec(0, 0);
}

function nearestPerch(perches: Perches, zone: Zone, at: Vec): Perch | null {
  let best: Perch | null = null;
  let bestDistance = Infinity;
  for (const perch of perches.list) {
    const q = perches.positionOf(perch.id);
    if (!isPerchInZone(zone, q)) {
      continue;
    }
    const d = Math.hypot(q.x - at.x, q.y - at.y);
    if (d < bestDistance) {
      bestDistance = d;
      best = perch;
    }
  }
  return best;
}

/** How far the cursor is from the butterfly: out of reach when it is away. */
function cursorDistance(b: Butterfly, cursor: Vec | null): number {
  if (!cursor) {
    return Infinity;
  }
  return Math.hypot(cursor.x - b.position.x, cursor.y - b.position.y);
}

/**
 * How much worse a leaf is for being near the cursor: a leaf close to it, or one whose way in passes
 * close to it, is strongly avoided; otherwise, the further from the cursor the better.
 */
function cursorPenalty(fromCursor: number, passesCursor: number): number {
  let near = 0;
  if (fromCursor < 140) {
    near = 900 - fromCursor * 3;
  }
  let inTheWay = 0;
  if (passesCursor < 110) {
    inTheWay = 260;
  }
  return near + inTheWay - Math.min(fromCursor, 300) * 0.25;
}

/** Somewhere to land: close by, and away from the cursor and from its path. */
function choosePerch(b: Butterfly, world: Surroundings): Perch {
  const { cursor, perches, zone } = world;
  let best = b.perch;
  let bestScore = Infinity;
  for (const perch of perches.list) {
    const q = perches.positionOf(perch.id);
    if (!isPerchInZone(zone, q)) {
      continue;
    }
    let score = Math.hypot(q.x - b.position.x, q.y - b.position.y);
    if (cursor) {
      const dc = Math.hypot(q.x - cursor.x, q.y - cursor.y);
      const pass = passDistance(b.position, q, cursor);
      score += cursorPenalty(dc, pass);
    }
    if (score < bestScore) {
      bestScore = score;
      best = perch;
    }
  }
  return best;
}

interface Escape {
  x: number;
  y: number;
  /** 0 when the cursor is at a safe distance … 1 when it is on top of the butterfly. */
  urgency: number;
}

/**
 * Where to go when chased: look a short way ahead in every direction, keep what stays inside the
 * zone, and prefer what ends farthest from the cursor without passing it. Against a wall or in a
 * corner the best way out runs along the wall and round the cursor, back toward open leaves.
 */
function escapeDirection(b: Butterfly, cursor: Vec, world: Surroundings): Escape {
  const { zone, cursorVelocity: cv, time: t } = world;
  const c = vec(cursor.x + cv.x * 0.1, cursor.y + cv.y * 0.1);
  const d = Math.hypot(b.position.x - c.x, b.position.y - c.y);
  const urgency = clamp((SAFE - d) / (SAFE - 34), 0, 1);
  const speed = Math.hypot(b.velocity.x, b.velocity.y);
  const look = 86;
  const wander = Math.sin(t * 0.61 + b.seed) * 1.9 + Math.sin(t * 1.43 + b.seed * 2.3) * 1.2;
  const directions = 24;
  const scores: number[] = [];
  let top = -Infinity;
  for (let k = 0; k < directions; k++) {
    const a = (k / directions) * Math.PI * 2;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    const ahead = vec(b.position.x + dx * look, b.position.y + dy * look);
    const q = pullInside(zone, ahead.x, ahead.y, 24);
    const blocked = Math.hypot(q.x - ahead.x, q.y - ahead.y);
    const pass = passDistance(b.position, q, c);
    let score =
      Math.hypot(q.x - c.x, q.y - c.y) +
      0.7 * Math.min(pass, 64) -
      0.9 * blocked +
      0.55 * Math.min(-zoneDistance(zone, q.x, q.y), 80) +
      9 * (dx * Math.cos(wander) + dy * Math.sin(wander));
    if (speed > 18) {
      score += (22 * (dx * b.velocity.x + dy * b.velocity.y)) / speed;
    }
    scores.push(score);
    top = Math.max(top, score);
  }
  let sx = 0;
  let sy = 0;
  let best = vec(1, 0);
  for (let k = 0; k < directions; k++) {
    const a = (k / directions) * Math.PI * 2;
    const weight = Math.exp((scores[k] - top) / 8);
    sx += Math.cos(a) * weight;
    sy += Math.sin(a) * weight;
    if (scores[k] === top) {
      best = vec(Math.cos(a), Math.sin(a));
    }
  }
  const m = Math.hypot(sx, sy);
  // Escape routes pulling opposite ways cancel out; then it takes the single best one.
  if (m <= 0.25) {
    return { x: best.x, y: best.y, urgency };
  }
  return { x: sx / m, y: sy / m, urgency };
}

/** Lean away from the zone's edge well before reaching it, so it banks off instead of bumping. */
function steerOffEdges(b: Butterfly, zone: Zone, e: Escape): number {
  const speed = Math.hypot(b.velocity.x, b.velocity.y);
  let near = 0;
  const here = zoneDistance(zone, b.position.x, b.position.y);
  if (here > -36) {
    const n = zoneNormal(zone, b.position.x, b.position.y);
    const k = clamp((here + 36) / 26, 0, 1.3);
    e.x -= n.x * k * 1.5;
    e.y -= n.y * k * 1.5;
    near = k;
  }
  if (speed > 8) {
    // And look where the current heading leads a quarter of a second from now.
    const reach = speed * 0.26 + 22;
    const ax = b.position.x + (b.velocity.x / speed) * reach;
    const ay = b.position.y + (b.velocity.y / speed) * reach;
    const ahead = zoneDistance(zone, ax, ay);
    if (ahead > -16) {
      const n = zoneNormal(zone, ax, ay);
      const k = clamp((ahead + 16) / 44, 0, 1.5);
      e.x -= n.x * k * 2.2;
      e.y -= n.y * k * 2.2;
      near = Math.max(near, k);
    }
  }
  return near;
}

/** Dodging: turn toward the escape direction at a bounded rate, faster the closer the cursor. */
function flee(b: Butterfly, world: Surroundings): number {
  const e = escapeDirection(b, world.cursor ?? vec(-9999, -9999), world);
  const near = steerOffEdges(b, world.zone, e);
  let speed = Math.hypot(b.velocity.x, b.velocity.y);
  // Once it is moving, it turns from where it is going; from a standstill, it sets off straight away.
  let phi = Math.atan2(e.y, e.x);
  if (speed > 8) {
    phi = Math.atan2(b.velocity.y, b.velocity.x);
  }
  const dphi = turnTo(phi * DEGREES, Math.atan2(e.y, e.x) * DEGREES) / DEGREES;
  const maxSwerve = 4.5 + 2.5 * e.urgency + 3 * Math.min(1, near);
  b.swerve += (clamp(dphi * 7, -maxSwerve, maxSwerve) - b.swerve) * Math.min(1, world.dt * 9);
  phi += b.swerve * world.dt;
  const cursorSpeed = Math.hypot(world.cursorVelocity.x, world.cursorVelocity.y);
  const target =
    112 + 238 * Math.pow(e.urgency, 0.8) + e.urgency * Math.min(70, cursorSpeed * 0.12);
  speed += (target - speed) * Math.min(1, world.dt * 4.5);
  b.velocity = vec(Math.cos(phi) * speed, Math.sin(phi) * speed);
  return 2.2 + 1.4 * e.urgency;
}

/** How far a landing butterfly is from its leaf, and how fast it beats its wings on the way. */
interface Approach {
  distance: number;
  frequency: number;
}

/** Flying in to the chosen perch, still giving the cursor a wide berth. */
function approach(b: Butterfly, world: Surroundings): Approach {
  const { cursor, dt, time } = world;
  b.swerve = 0;
  const q = world.perches.positionOf(b.perch.id);
  const distance = Math.hypot(q.x - b.position.x, q.y - b.position.y) || 0.001;
  let dx = (q.x - b.position.x) / distance;
  let dy = (q.y - b.position.y) / distance;
  const d = cursorDistance(b, cursor);
  if (cursor && d < 160) {
    const k = clamp((160 - d) / 60, 0, 1.1) * clamp(distance / 60, 0, 1);
    dx += ((b.position.x - cursor.x) / d) * k;
    dy += ((b.position.y - cursor.y) / d) * k;
    const m = Math.hypot(dx, dy) || 1;
    dx /= m;
    dy /= m;
  }
  const speed = Math.min(150, distance * 3.2);
  if (distance < 30 && b.restHeading === null) {
    const jitter = Math.sin(time * 7.1 + b.seed) * 16;
    const along = b.perch.heading;
    // Sit facing whichever way along the leaf takes the smaller turn.
    let facing = along + 180;
    if (Math.abs(turnTo(b.heading, along)) < 90) {
      facing = along;
    }
    b.restHeading = facing + jitter;
  }
  const gain = 7;
  let ax = (dx * speed - b.velocity.x) * gain;
  let ay = (dy * speed - b.velocity.y) * gain;
  const am = Math.hypot(ax, ay);
  if (am > 1700) {
    ax *= 1700 / am;
    ay *= 1700 / am;
  }
  b.velocity = vec(b.velocity.x + ax * dt, b.velocity.y + ay * dt);
  return { distance, frequency: 1.05 + 1.3 * Math.min(1, distance / 70) };
}

/**
 * The zone's edge is a cushion: the closer the butterfly gets, the less of its speed may point
 * outward, and what is taken away is turned along the edge. It never reaches the edge with speed
 * left to lose.
 */
function cushion(b: Butterfly, zone: Zone): void {
  const s = zoneDistance(zone, b.position.x, b.position.y);
  if (s <= -32) {
    return;
  }
  const n = zoneNormal(zone, b.position.x, b.position.y);
  const outward = b.velocity.x * n.x + b.velocity.y * n.y;
  const cap = Math.max(0, -WALL - s) * 14;
  if (outward > cap) {
    const was = Math.hypot(b.velocity.x, b.velocity.y);
    let tx = b.velocity.x - n.x * outward;
    let ty = b.velocity.y - n.y * outward;
    let tm = Math.hypot(tx, ty);
    if (tm < 1) {
      tx = -n.y;
      ty = n.x;
      tm = 1;
    }
    let along = tm;
    if (b.mode === "flee") {
      along = Math.sqrt(Math.max(0, was * was - cap * cap));
    }
    b.velocity = vec(n.x * cap + (tx / tm) * along, n.y * cap + (ty / tm) * along);
  }
  if (s > -WALL) {
    b.position = vec(b.position.x - n.x * (s + WALL), b.position.y - n.y * (s + WALL));
  }
}

interface Steering {
  frequency: number;
  flight: number;
  heading: number | null;
  headingRate: number;
}

function sit(b: Butterfly, world: Surroundings): Steering {
  const q = world.perches.positionOf(b.perch.id);
  const k = Math.min(1, world.dt * 18);
  b.position = vec(
    b.position.x + (q.x + b.seat.x - b.position.x) * k,
    b.position.y + (q.y + b.seat.y - b.position.y) * k,
  );
  const steering = {
    // A slow breath, a little different for each butterfly so they never move in step.
    frequency: 0.14 + (b.seed % 1) * 0.03,
    flight: 0,
    heading: b.restHeading,
    headingRate: 5,
  };
  const { cursor } = world;
  const d = cursorDistance(b, cursor);
  if (cursor && d < WAKE) {
    const away = vec(
      (b.position.x - cursor.x) / Math.max(d, 1),
      (b.position.y - cursor.y) / Math.max(d, 1),
    );
    b.mode = "flee";
    b.calm = 0;
    b.velocity = vec(away.x * 46, away.y * 46 - 16);
    b.restHeading = null;
  }
  return steering;
}

function updateMode(b: Butterfly, world: Surroundings): void {
  const { cursor } = world;
  const d = cursorDistance(b, cursor);
  if (b.mode === "flee") {
    if (d > SAFE) {
      b.calm += world.dt;
    } else {
      b.calm = 0;
    }
    if (b.calm > 0.42) {
      b.perch = choosePerch(b, world);
      b.seat = vec(0, 0);
      b.mode = "land";
      b.restHeading = null;
    }
    return;
  }
  if (d < ABORT) {
    b.mode = "flee";
    b.calm = 0;
    b.restHeading = null;
  }
}

function fly(b: Butterfly, world: Surroundings): Steering {
  updateMode(b, world);
  let distance = Infinity;
  let frequency: number;
  if (b.mode === "flee") {
    frequency = flee(b, world);
  } else {
    const landing = approach(b, world);
    distance = landing.distance;
    frequency = landing.frequency;
  }
  b.position = vec(b.position.x + b.velocity.x * world.dt, b.position.y + b.velocity.y * world.dt);
  cushion(b, world.zone);

  const speed = Math.hypot(b.velocity.x, b.velocity.y);
  // Landing, it glides the last stretch in.
  let flight = clamp(speed / 150, 0, 1);
  if (b.mode === "land") {
    flight *= clamp(distance / 36, 0, 1);
  }
  const steering: Steering = { frequency, flight, heading: null, headingRate: 5 };
  if (b.mode === "land" && distance < 30 && b.restHeading !== null) {
    steering.heading = b.restHeading;
    steering.headingRate = 6;
  } else if (speed > 22) {
    // Tight while dodging, so the body never trails its own turn.
    steering.heading = Math.atan2(b.velocity.y, b.velocity.x) * DEGREES + 90;
    steering.headingRate = b.mode === "flee" ? 20 : 10;
  }
  if (b.mode === "land" && distance < 0.9 && speed < 14) {
    b.mode = "perch";
    b.velocity = vec(0, 0);
  }
  return steering;
}

function steer(b: Butterfly, world: Surroundings): Steering {
  if (b.mode === "perch") {
    return sit(b, world);
  }
  return fly(b, world);
}

/** Advances the butterfly by `world.dt` and returns how to draw it. */
export function stepButterfly(b: Butterfly, world: Surroundings): Pose {
  const { dt, time: t } = world;
  const steering = steer(b, world);

  const rate = steering.headingRate;
  let pull = 0;
  if (steering.heading !== null) {
    pull = rate * rate * turnTo(b.heading, steering.heading);
  }
  b.headingRate = clamp(b.headingRate + (pull - 2 * rate * b.headingRate) * dt, -640, 640);
  b.heading += b.headingRate * dt;
  b.turn += (b.headingRate - b.turn) * Math.min(1, dt * 6);
  b.lift += (steering.flight - b.lift) * Math.min(1, dt * 7);
  if (b.mode === "perch" && b.lift < 0.003) {
    b.lift = 0;
  }
  b.frequency += (steering.frequency - b.frequency) * Math.min(1, dt * 3.2);
  b.phase += b.frequency * dt * Math.PI * 2;

  const fold = 1 - (0.78 * (1 - Math.cos(b.phase))) / 2;
  const bank = clamp(b.turn / 300, -1, 1) * b.lift;
  const idle = breathingAngle(b.phase);
  const [open, closed] = WING_ANGLES.flight;
  const beat = open + ((closed - open) * (1 - fold)) / 0.78;
  const raised = idle + (beat - idle) * b.lift;
  const roll = WING_ANGLES.roll * bank;

  // A little flutter while airborne; none at rest, so it lands exactly on the leaf.
  const hr = (b.heading - 90) / DEGREES;
  const fx = Math.cos(hr);
  const fy = Math.sin(hr);
  const sideways =
    (Math.sin(t * 5.3 + b.seed) * 1.5 + Math.sin(t * 8.9 + b.seed * 1.7) * 0.7) * b.lift;
  const surge = Math.sin(b.phase) * 1.1 * b.lift;
  return {
    x: b.position.x + fx * surge - fy * sideways,
    y: b.position.y + fy * surge + fx * sideways,
    heading: b.heading + Math.sin(t * 4.1 + b.seed) * 3 * b.lift,
    wings: [raised + roll, raised - roll],
  };
}
