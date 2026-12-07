// The mark: a tesseract, drawn in the lamp's ink. The sixteen corners of a
// four-dimensional cube, rotated in two planes at once and projected down to
// the page. Every place the mark appears is drawn here, turning or still, so
// it has the same proportions, line weights and speeds wherever it is.

const VERTICES: number[][] = Array.from({ length: 16 }, (_, i) => [0, 1, 2, 3].map((bit) => ((i >> bit) & 1 ? 1 : -1)));
export const EDGES: [number, number][] = [];
for (let a = 0; a < 16; a++) for (let bit = 0; bit < 4; bit++) if (!((a >> bit) & 1)) EDGES.push([a, a | (1 << bit)]);

/** The two perspective divides: the eye's distance in w, then in z, and how far z reaches. */
const EYE_W = 3;
const EYE_Z = 4.2;
const REACH_Z = 1.6;


/**
 * The furthest any corner can ever be drawn from the centre, in projected
 * units. A corner is always 2 from the origin however it is turned, and it is
 * drawn at (x, y) / (EYE_Z (EYE_W - w) - REACH_Z z). Over the whole sphere of
 * radius 2 that is largest at 2 / sqrt(K² - 4 C²), with K = EYE_Z EYE_W and
 * C² = EYE_Z² + REACH_Z². No rotation can do better, so nothing drawn inside
 * this radius is ever clipped.
 */
export const MAX_RADIUS = 2 / Math.sqrt((EYE_Z * EYE_W) ** 2 - 4 * (EYE_Z ** 2 + REACH_Z ** 2));

/** Sizes as fractions of the mark's box. */
export const DOT = 1 / 46;
export const LINE = 1 / 60;
/** The figure, dots included, stays inside a circle of this radius: within the lamp's ring. */
export const FIGURE_RADIUS = 0.46;
/** Projected units to box widths. */
export const SCALE = (FIGURE_RADIUS - DOT) / MAX_RADIUS;

function rotate(point: number[], i: number, j: number, angle: number): void {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const a = point[i]!;
  const b = point[j]!;
  point[i] = a * c - b * s;
  point[j] = a * s + b * c;
}

export interface Corner {
  x: number;
  y: number;
  /** Position in the fourth dimension, -2 to 2; nearer corners are inked more heavily. */
  depth: number;
}

/** The sixteen corners at time `t` (seconds), in projected units around the origin. */
export function project(t: number): Corner[] {
  return VERTICES.map((vertex) => {
    const p = vertex.slice();
    rotate(p, 0, 3, t * 0.55); // through the fourth dimension: the cube turns inside out
    rotate(p, 1, 2, t * 0.31);
    rotate(p, 0, 1, t * 0.17);
    rotate(p, 1, 2, 0.5); // a fixed tilt, so it never sits square to the page
    const w = 1 / (EYE_W - p[3]!);
    const z = 1 / (EYE_Z - p[2]! * w * REACH_Z);
    return { x: p[0]! * w * z, y: p[1]! * w * z, depth: p[3]! };
  });
}

/**
 * The still mark (the header, the app icon, reduced motion): a cube with a
 * smaller cube inside it, their corners joined. It is the same tesseract seen
 * straight down the fourth dimension, so its two cubic ends sit one inside
 * the other, turned a little so that both read as cubes.
 */
export function still(): Corner[] {
  return VERTICES.map((vertex) => {
    const p = vertex.slice();
    rotate(p, 0, 2, 0.62);
    rotate(p, 1, 2, 0.4);
    const w = 1 / (EYE_W - p[3]!);
    const z = 1 / (EYE_Z - p[2]! * w * REACH_Z);
    return { x: p[0]! * w * z, y: p[1]! * w * z, depth: p[3]! };
  });
}

export const edgeInk = (a: Corner, b: Corner) => 0.28 + 0.72 * ((a.depth + b.depth) / 4 + 0.5);
export const dotInk = (p: Corner) => 0.45 + 0.55 * (p.depth / 2 + 0.5);

export interface Hypercube {
  /** Starts or stops it turning. Stopped, it shows the still pose. */
  turn(on: boolean): void;
}

/**
 * Fills `host` with the mark. Turning, every instance keeps the same clock, so
 * two on one page move together. It never turns when the reader prefers
 * reduced motion, and it stops by itself once `host` leaves the page.
 */
export function hypercube(host: HTMLElement, turning = true): Hypercube {
  const canvas = document.createElement("canvas");
  canvas.className = "hypercube";
  host.append(canvas);
  const ctx = canvas.getContext("2d");
  if (!ctx) return { turn() {} };
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let on = turning && !reduced;
  let raf = 0;

  function draw(t: number | null): void {
    const size = host.clientWidth;
    if (size <= 0) return;
    const ratio = Math.min(devicePixelRatio || 1, 3);
    const pixels = Math.round(size * ratio);
    if (canvas.width !== pixels) canvas.width = canvas.height = pixels;
    const points = t === null ? still() : project(t);
    const tone = getComputedStyle(host).getPropertyValue("--tone").trim() || "#004444";
    const scale = size * SCALE;
    const at = (p: Corner) => [size / 2 + p.x * scale, size / 2 + p.y * scale] as const;

    ctx!.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx!.clearRect(0, 0, size, size);
    ctx!.strokeStyle = ctx!.fillStyle = tone;
    ctx!.lineCap = "round";
    ctx!.lineWidth = Math.max(0.8, size * LINE);
    for (const [a, b] of EDGES) {
      const pa = points[a]!;
      const pb = points[b]!;
      ctx!.globalAlpha = edgeInk(pa, pb);
      ctx!.beginPath();
      ctx!.moveTo(...at(pa));
      ctx!.lineTo(...at(pb));
      ctx!.stroke();
    }
    for (const p of points) {
      ctx!.globalAlpha = dotInk(p);
      ctx!.beginPath();
      ctx!.arc(...at(p), Math.max(1, size * DOT), 0, Math.PI * 2);
      ctx!.fill();
    }
  }

  function tick(now: number): void {
    raf = 0;
    if (!canvas.isConnected || !on) return;
    draw(now / 1000);
    raf = requestAnimationFrame(tick);
  }

  const refresh = () => {
    if (!on) draw(null);
    else if (!raf) raf = requestAnimationFrame(tick);
  };

  // Fires when the host first has a size (it may be built before it is on the
  // page) and whenever that size changes.
  new ResizeObserver(refresh).observe(host);

  return {
    turn(next: boolean) {
      on = next && !reduced;
      // The tone often changes with the state; let the new style land first.
      requestAnimationFrame(refresh);
    },
  };
}
