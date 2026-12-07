// The wandering lamp: the Djinni itself. It lives in the title, where the mark
// is, and behaves like a small genie: every so often its figure bursts into a
// ring of dashes, and a moment later it re-forms somewhere else on the page,
// or back in the title. It takes up no room of its own: it floats over the
// sheet, and keeps off only the controls. It can also be picked up, dragged
// and thrown: it keeps its momentum, bounces off the edges of the sheet and
// wanders on from where it comes to rest. Styles are set through the CSSOM
// and the Web Animations API only; the page's CSP allows no inline styles.

import { atRest, caught, clampTo, inWell, launch, pull, step, type Body, type Bounds, type Well } from "./fling.ts";

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface Spot {
  x: number;
  y: number;
  /** True for its place in the title. */
  home?: boolean;
}

const MOTES = 12;
const POP_MS = 340;
const REFORM_MS = 600;
const OVERSHOOT = "cubic-bezier(0.34, 1.56, 0.64, 1)";
const FLING = "cubic-bezier(0.15, 0.8, 0.3, 1)";

/** How far a press may move, in pixels, and still be a tap. */
const SLOP = 6;
/** A release slower than this many pixels a second is a drop, not a throw. */
const THROW = 140;
/** Gap kept between the lamp and the edges it bounces off. */
const EDGE = 4;
/** How often a hop from somewhere on the page is the hop back to the title. */
const HOMING = 0.6;
/** How far from its place in the title the pull of home is felt, in pixels. */
const REACH = 210;

const between = (low: number, high: number) => low + Math.random() * (high - low);

export interface WanderEvents {
  /** Pressed and let go without being moved, or pressed from the keyboard. */
  tap?(): void;
  /** Picked up: a drag has begun. */
  lift?(): void;
  /** Come to rest somewhere new: after a hop, a drag, a throw or a resize. */
  rest?(): void;
}

export interface Wanderer {
  /** True when it is neither mid-pop, in the hand nor in flight. */
  idle(): boolean;
  /** Sends it back to the title now. */
  home(): void;
  /** Stops everything, clears every timer and takes it off the page. */
  stop(): void;
  /** Keeps it from wandering off until the returned function is called. It can still be dragged. */
  hold(): () => void;
}

export interface WanderPlaces {
  /** The sheet it floats over; it is positioned from this element's corner. */
  shell: HTMLElement;
  /** The part of the sheet it hops around in. */
  stage: HTMLElement;
  /** The mark in the title: where it lives. Hidden while the lamp stands in for it. */
  mark: HTMLElement;
}

/**
 * Puts the lamp on the sheet, in the title, and starts it wandering. When the
 * reader prefers reduced motion it neither wanders nor keeps momentum, but it
 * can still be moved by hand.
 */
export function wander(lampEl: HTMLElement, { shell, stage, mark }: WanderPlaces, events: WanderEvents = {}): Wanderer {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches || typeof lampEl.animate !== "function";

  // The slot is a point at the sheet's corner that the lamp, and anything it
  // says, is positioned from.
  const slot = document.createElement("div");
  slot.className = "lamp-slot";
  slot.append(lampEl);
  shell.append(slot);
  lampEl.classList.add("lamp-wander");
  mark.classList.add("mark-out");

  const [field, disc] = Array.from(lampEl.children) as HTMLElement[];
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const timers = new Set<number>();
  let idle = 0;
  let busy = false;
  let stopped = false;
  let atHome = true;
  /** Asked to go back to the title at the next hop. */
  let wantHome = false;
  let motes: HTMLElement[] = [];
  let running: Animation[] = [];
  /** How many callers are holding it in place. */
  let holds = 0;
  /** The press in progress, if any. */
  let drag: { id: number; startX: number; startY: number; originX: number; originY: number; moved: boolean; trail: { t: number; x: number; y: number }[] } | null = null;
  /** The animation frame of a throw in flight; 0 when not flying. */
  let flight = 0;
  let dragEnded = -Infinity;
  /** A tap that arrived mid-pop; it is answered once the lamp has re-formed. */
  let tapWaiting = false;

  const later = (ms: number, fn: () => void) => {
    const id = window.setTimeout(() => {
      timers.delete(id);
      if (!stopped) fn();
    }, ms);
    timers.add(id);
    return id;
  };

  const schedule = (ms: number) => {
    window.clearTimeout(idle);
    timers.delete(idle);
    if (!still && !stopped && !document.hidden && holds === 0 && !drag && !flight) idle = later(ms, pop);
  };

  const settle = () => {
    for (const animation of running) animation.cancel();
    running = [];
    for (const mote of motes) mote.remove();
    motes = [];
  };

  // --- Where it may sit ------------------------------------------------------

  /** A box in the slot's own coordinates. */
  const local = (rect: DOMRect): Box => {
    const origin = slot.getBoundingClientRect();
    return { left: rect.left - origin.left, top: rect.top - origin.top, right: rect.right - origin.left, bottom: rect.bottom - origin.top };
  };

  /** The controls on the sheet, and whatever the Djinni is saying: the only things it will not sit on. */
  const obstacles = (): Box[] => Array.from(shell.querySelectorAll("button:not(.lamp), input, textarea, a, .bubble"), (control) => local(control.getBoundingClientRect()));

  const clear = (x: number, y: number, size: number, blocked: Box[]) => {
    const pad = 7;
    return !blocked.some((b) => x - pad < b.right && x + size + pad > b.left && y - pad < b.bottom && y + size + pad > b.top);
  };

  /** Its diameter away from the title: a little larger where the page is wide. */
  const diameter = () => Math.round((stage.clientWidth >= 56 * rem ? 4.2 : 3.4) * rem);

  /** Where its corner is now, from the slot. */
  const offset = () => ({ x: parseFloat(lampEl.style.left) || 0, y: parseFloat(lampEl.style.top) || 0 });

  const moveTo = (x: number, y: number) => {
    lampEl.style.left = `${x.toFixed(1)}px`;
    lampEl.style.top = `${y.toFixed(1)}px`;
  };

  const setHome = (home: boolean) => {
    atHome = home;
    lampEl.classList.toggle("lamp-home", home);
  };

  /** Its place in the title: exactly where the mark is drawn. */
  const homeSpot = (): Spot & { size: number } => {
    const box = local(mark.getBoundingClientRect());
    return { x: box.left, y: box.top, size: box.right - box.left, home: true };
  };

  /** Where its corner may be when it is carried or thrown: anywhere on the sheet. */
  const room = (): Bounds => {
    const size = lampEl.offsetWidth;
    return { left: EDGE, top: EDGE, right: shell.clientWidth - size - EDGE, bottom: shell.clientHeight - size - EDGE };
  };

  /**
   * Its next perch: often the title, otherwise somewhere on the page. It may
   * land on text, but not on a control, and not right beside where it is.
   */
  const choose = (): Spot => {
    if (wantHome || (!atHome && Math.random() < HOMING)) return homeSpot();
    const size = diameter();
    const area = local(stage.getBoundingClientRect());
    const width = Math.max(0, area.right - area.left - size - 2 * EDGE);
    const height = Math.max(0, area.bottom - area.top - size - 2 * EDGE);
    const here = offset();
    const blocked = obstacles();
    let fallback: Spot | null = null;
    for (let tries = 0; tries < 40; tries++) {
      const spot = { x: Math.round(area.left + EDGE + Math.random() * width), y: Math.round(area.top + EDGE + Math.random() * height) };
      if (!clear(spot.x, spot.y, size, blocked)) continue;
      fallback = spot;
      if (Math.hypot(spot.x - here.x, spot.y - here.y) > Math.min(width, height, size * 3) * 0.6) return spot;
    }
    return fallback ?? homeSpot();
  };

  const place = (spot: Spot) => {
    wantHome = false;
    setHome(!!spot.home);
    lampEl.style.setProperty("--size", `${spot.home ? homeSpot().size : diameter()}px`);
    moveTo(spot.x, spot.y);
  };

  // --- The pop and the return ------------------------------------------------

  const makeMotes = () => {
    motes = Array.from({ length: MOTES }, (_, i) => {
      const mote = document.createElement("span");
      mote.className = i % 3 === 2 ? "lamp-mote lamp-mote-dot" : "lamp-mote";
      lampEl.append(mote);
      return mote;
    });
  };

  const at = (angle: number, radius: number, scale = 1) => `rotate(${angle.toFixed(1)}deg) translateY(${(-radius).toFixed(1)}px) scale(${scale})`;

  function pop(): void {
    if (busy || stopped) return;
    busy = true;
    window.clearTimeout(idle);
    timers.delete(idle);

    const size = lampEl.offsetWidth;
    const ring = size * 0.3;
    running.push(
      // It swells like a bubble under strain, then lets go.
      disc!.animate(
        [
          { transform: "scale(1)", opacity: 1, easing: "cubic-bezier(0.3, 0, 0.4, 1)" },
          { transform: "scale(1.16)", opacity: 1, offset: 0.5, easing: "ease-out" },
          { transform: "scale(1.3)", opacity: 0, offset: 0.8 },
          { transform: "scale(1.3)", opacity: 0 },
        ],
        { duration: POP_MS - 40, fill: "forwards" },
      ),
      field!.animate([{ transform: "scale(1)" }, { transform: "scale(1.25)", opacity: 0 }], { duration: POP_MS - 40, easing: "ease-out", fill: "forwards" }),
    );
    makeMotes();
    motes.forEach((mote, i) => {
      const angle = (360 / MOTES) * i + between(-9, 9);
      const reach = ring * 1.17 + size * between(0.32, 0.72) + 6;
      // Thrown fast and slowing; the fade is timed apart so they are seen in flight.
      const timing = { duration: 210, delay: POP_MS - 210 - between(0, 20), fill: "both" as const };
      running.push(
        mote.animate([{ transform: at(angle, ring * 1.14) }, { transform: at(angle + between(-14, 14), reach, 0.6) }], { ...timing, easing: FLING }),
        mote.animate([{ opacity: 0 }, { opacity: 1, offset: 0.1 }, { opacity: 1, offset: 0.45 }, { opacity: 0 }], timing),
      );
    });

    later(POP_MS, () => {
      lampEl.classList.add("lamp-gone");
      settle();
      later(between(400, 700), reform);
    });
  }

  function reform(): void {
    place(choose());
    events.rest?.();
    lampEl.classList.remove("lamp-gone");

    const size = lampEl.offsetWidth;
    const ring = size * 0.3;
    running.push(
      disc!.animate(
        [
          { transform: "scale(0.5) rotate(-110deg)", opacity: 0 },
          { opacity: 1, offset: 0.45 },
          { transform: "scale(1) rotate(0deg)", opacity: 1 },
        ],
        { duration: 400, delay: REFORM_MS - 400, easing: OVERSHOOT, fill: "backwards" },
      ),
      field!.animate([{ transform: "scale(0.6)", opacity: 0 }, { transform: "scale(1)" }], { duration: REFORM_MS, easing: "ease-out", fill: "backwards" }),
    );
    makeMotes();
    motes.forEach((mote, i) => {
      const angle = (360 / MOTES) * i + between(-6, 6);
      const from = ring + size * between(0.4, 0.8) + 6;
      const timing = { duration: 420, delay: between(0, 40), fill: "both" as const };
      running.push(
        mote.animate([{ transform: at(angle - between(40, 70), from, 0.6) }, { transform: at(angle, ring), offset: 0.75 }, { transform: at(angle + 6, ring) }], {
          ...timing,
          easing: "cubic-bezier(0.4, 0, 0.2, 1)",
        }),
        mote.animate([{ opacity: 0 }, { opacity: 1, offset: 0.35 }, { opacity: 1, offset: 0.75 }, { opacity: 0 }], timing),
      );
    });

    later(REFORM_MS + 20, () => {
      settle();
      busy = false;
      if (tapWaiting) {
        tapWaiting = false;
        events.tap?.();
      }
      schedule(between(7000, 12000));
    });
  }

  // --- In the hand ------------------------------------------------------------

  /** True when it sits on top of a control, where it should not stay long. */
  const inTheWay = () => {
    if (atHome) return false;
    const { x, y } = offset();
    return !clear(x, y, lampEl.offsetWidth, obstacles());
  };

  const resume = () => {
    if (inTheWay()) schedule(between(2500, 4000));
    else schedule(between(7000, 12000));
  };

  const land = () => {
    lampEl.classList.remove("lamp-held");
    events.rest?.();
    resume();
  };

  /** Home as a place for its corner at the size it has now, with the reach of its pull. */
  const well = (): Well => {
    const home = homeSpot();
    const spare = (home.size - lampEl.offsetWidth) / 2;
    return { x: home.x + spare, y: home.y + spare, reach: Math.min(REACH, shell.clientWidth * 0.45) };
  };

  /** Drawn all the way in: it takes its place in the title again. */
  const dock = () => {
    place(homeSpot());
    land();
  };

  const fly = (from: Body) => {
    let body = from;
    let last = performance.now();
    const home = well();
    const frame = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.05);
      body = step(pull(body, home, dt), room(), dt);
      last = now;
      moveTo(body.x, body.y);
      if (caught(body, home)) {
        flight = 0;
        dock();
      } else if (atRest(body) && !inWell(body, home)) {
        flight = 0;
        land();
      } else flight = requestAnimationFrame(frame);
    };
    flight = requestAnimationFrame(frame);
  };

  const onDown = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0 || busy || stopped || drag) return;
    // A press catches it in flight.
    if (flight) {
      cancelAnimationFrame(flight);
      flight = 0;
      lampEl.classList.remove("lamp-held");
      events.rest?.();
    }
    window.clearTimeout(idle);
    timers.delete(idle);
    const { x, y } = offset();
    drag = { id: event.pointerId, startX: event.clientX, startY: event.clientY, originX: x, originY: y, moved: false, trail: [] };
    lampEl.setPointerCapture?.(event.pointerId);
  };

  const onMove = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < SLOP) return;
      drag.moved = true;
      // Lifted out of the title, it grows to its roaming size around the pointer.
      if (atHome) {
        const grown = diameter();
        const shrunk = lampEl.offsetWidth;
        drag.originX -= (grown - shrunk) / 2;
        drag.originY -= (grown - shrunk) / 2;
        setHome(false);
        lampEl.style.setProperty("--size", `${grown}px`);
      }
      lampEl.classList.add("lamp-held");
      events.lift?.();
    }
    const spot = clampTo(drag.originX + dx, drag.originY + dy, room());
    moveTo(spot.x, spot.y);
    drag.trail.push({ t: event.timeStamp, x: event.clientX, y: event.clientY });
    while (drag.trail.length > 2 && event.timeStamp - drag.trail[0]!.t > 90) drag.trail.shift();
  };

  const onUp = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id) return;
    const { moved, trail } = drag;
    drag = null;
    if (lampEl.hasPointerCapture?.(event.pointerId)) lampEl.releasePointerCapture(event.pointerId);
    if (!moved) return resume();
    dragEnded = performance.now();
    const first = trail[0];
    const last = trail.at(-1);
    // Held still before letting go, it is dropped where it is.
    const seconds = first && last && event.timeStamp - last.t < 60 ? (last.t - first.t) / 1000 : 0;
    const vx = seconds > 0 ? (last!.x - first!.x) / seconds : 0;
    const vy = seconds > 0 ? (last!.y - first!.y) / seconds : 0;
    const { x, y } = offset();
    const thrown = !still && event.type !== "pointercancel" && Math.hypot(vx, vy) >= THROW;
    // Let go near home, it is drawn in the rest of the way.
    if (thrown || (!still && event.type !== "pointercancel" && inWell({ x, y, vx: 0, vy: 0 }, well()))) fly(launch(x, y, thrown ? vx : 0, thrown ? vy : 0));
    else land();
  };

  const onClick = () => {
    // The click that ends a drag is not a tap.
    if (stopped || performance.now() - dragEnded < 350) return;
    if (busy) tapWaiting = true;
    else events.tap?.();
  };

  // --- Wiring ----------------------------------------------------------------

  const onVisibility = () => {
    if (document.hidden) {
      window.clearTimeout(idle);
      timers.delete(idle);
    } else if (!busy) schedule(between(3000, 6000));
  };

  // When the sheet changes size the title may move, and the page it roams shrinks.
  const resized = new ResizeObserver(() => {
    if (busy || drag || flight) return;
    if (atHome) place(homeSpot());
    else {
      lampEl.style.setProperty("--size", `${diameter()}px`);
      const { x, y } = offset();
      const spot = clampTo(x, y, room());
      moveTo(spot.x, spot.y);
    }
    events.rest?.();
  });

  lampEl.addEventListener("pointerdown", onDown);
  lampEl.addEventListener("pointermove", onMove);
  lampEl.addEventListener("pointerup", onUp);
  lampEl.addEventListener("pointercancel", onUp);
  lampEl.addEventListener("click", onClick);
  document.addEventListener("visibilitychange", onVisibility);
  resized.observe(shell);
  resized.observe(mark);
  place(homeSpot());
  schedule(between(5000, 8000));

  return {
    idle: () => !busy && !drag && !flight,
    home() {
      if (stopped || atHome) return;
      if (still || drag || flight) {
        if (!drag && !flight) {
          place(homeSpot());
          events.rest?.();
        }
        return;
      }
      wantHome = true;
      if (!busy) pop();
    },
    stop() {
      stopped = true;
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
      settle();
      cancelAnimationFrame(flight);
      flight = 0;
      drag = null;
      resized.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      slot.remove();
      mark.classList.remove("mark-out");
    },
    hold() {
      holds += 1;
      window.clearTimeout(idle);
      timers.delete(idle);
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        holds -= 1;
        if (!stopped && !busy) resume();
      };
    },
  };
}
