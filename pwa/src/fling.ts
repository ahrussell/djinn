// How the Djinni moves after it is thrown: it keeps its momentum, slows as if
// through thick air, and bounces off the edges of the page. No DOM here, so
// it can be tested.

export interface Body {
  /** Top-left corner, in pixels. */
  x: number;
  y: number;
  /** Pixels per second. */
  vx: number;
  vy: number;
}

/** Where the body's top-left corner may be. */
export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Share of its speed lost each second, as a rate: v(t) = v0 e^(-DRAG t). */
const DRAG = 2.4;
/** Share of its speed kept through a bounce. */
const BOUNCE = 0.62;
/** Below this many pixels a second it is at rest. */
const REST = 22;
const MAX_SPEED = 4200;

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

export function clampTo(x: number, y: number, bounds: Bounds): { x: number; y: number } {
  return { x: clamp(x, bounds.left, bounds.right), y: clamp(y, bounds.top, bounds.bottom) };
}

/** A throw at the speed the pointer was moving, capped so it cannot be flung absurdly. */
export function launch(x: number, y: number, vx: number, vy: number): Body {
  const speed = Math.hypot(vx, vy);
  const cap = speed > MAX_SPEED ? MAX_SPEED / speed : 1;
  return { x, y, vx: vx * cap, vy: vy * cap };
}

export function atRest(body: Body): boolean {
  return Math.hypot(body.vx, body.vy) < REST;
}

/** The body `dt` seconds later. Always inside the bounds, and never faster than before. */
export function step(body: Body, bounds: Bounds, dt: number): Body {
  const slow = Math.exp(-DRAG * dt);
  let { x, y, vx, vy } = body;
  vx *= slow;
  vy *= slow;
  x += vx * dt;
  y += vy * dt;
  const right = Math.max(bounds.left, bounds.right);
  const bottom = Math.max(bounds.top, bounds.bottom);
  // One reflection per edge is enough: a second is clamped below.
  if (x < bounds.left) {
    x = bounds.left + (bounds.left - x) * BOUNCE;
    vx = Math.abs(vx) * BOUNCE;
  } else if (x > right) {
    x = right - (x - right) * BOUNCE;
    vx = -Math.abs(vx) * BOUNCE;
  }
  if (y < bounds.top) {
    y = bounds.top + (bounds.top - y) * BOUNCE;
    vy = Math.abs(vy) * BOUNCE;
  } else if (y > bottom) {
    y = bottom - (y - bottom) * BOUNCE;
    vy = -Math.abs(vy) * BOUNCE;
  }
  return { ...clampTo(x, y, bounds), vx, vy };
}

// --- The pull of home ---------------------------------------------------------
// The Djinni's place in the title draws it in: thrown towards it, a body bends
// its path, slows, and is caught. Inside the well it never comes to rest
// anywhere but home.

/** Where the body's top-left corner is when it is home, and how far the pull reaches. */
export interface Well {
  x: number;
  y: number;
  reach: number;
}

/** Pixels per second squared at the centre of the well; a sixth of that at its rim. */
const PULL = 5200;
/** Extra drag at the centre, so a body falling in does not sling straight out again. */
const THICK = 7;
/** Within this many pixels, and no faster than SWIFT, it is caught. */
const CATCH = 26;
const SWIFT = 1500;

export const inWell = (body: Body, well: Well) => Math.hypot(well.x - body.x, well.y - body.y) < well.reach;

export function caught(body: Body, well: Well): boolean {
  const distance = Math.hypot(well.x - body.x, well.y - body.y);
  return distance < CATCH / 3 || (distance < CATCH && Math.hypot(body.vx, body.vy) < SWIFT);
}

/** The body's velocity after `dt` seconds of the well's pull. Outside its reach, unchanged. */
export function pull(body: Body, well: Well, dt: number): Body {
  const dx = well.x - body.x;
  const dy = well.y - body.y;
  const distance = Math.hypot(dx, dy);
  if (distance >= well.reach || distance === 0) return body;
  const depth = 1 - distance / well.reach;
  const force = PULL * (1 / 6 + (5 / 6) * depth);
  const thick = Math.exp(-THICK * depth * dt);
  return { ...body, vx: (body.vx + (dx / distance) * force * dt) * thick, vy: (body.vy + (dy / distance) * force * dt) * thick };
}
