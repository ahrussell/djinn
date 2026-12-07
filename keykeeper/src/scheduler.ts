// Scheduled check-ins: what makes a Djinni proactive. On a fixed interval
// each user's agent is woken with no message waiting and asked to look at
// what is new.
//
// This holds no keys and decides nothing but when. Whether a wake happens is
// still key release's call (delegation in force, keys held, budget left).

import { createHash } from "node:crypto";
import type { Clock } from "./keyrelease.ts";
import type { Db } from "./store.ts";

const MINUTE_MS = 60_000;

export class Scheduler {
  #db: Db;
  #tick: (userId: string) => void;
  #clock: Clock;
  #everyMs: number;
  /** The slot each user was last seen in; a check-in is due when it changes. */
  #slots = new Map<string, number>();
  #timer: unknown = null;

  constructor(db: Db, tick: (userId: string) => void, clock: Clock, everyMinutes: number) {
    this.#db = db;
    this.#tick = tick;
    this.#clock = clock;
    this.#everyMs = everyMinutes * MINUTE_MS;
  }

  start(): void {
    if (this.#everyMs <= 0 || this.#timer !== null) return;
    const step = () => {
      this.run();
      this.#timer = this.#clock.setTimer(step, MINUTE_MS);
    };
    step();
  }

  stop(): void {
    if (this.#timer !== null) this.#clock.clearTimer(this.#timer);
    this.#timer = null;
  }

  /** Checks every user once. A user first seen now waits for their next slot. */
  run(): void {
    const now = this.#clock.now();
    for (const [userId, user] of Object.entries(this.#db.state.users)) {
      if (!user.delegation) continue;
      const slot = Math.floor((now + this.#offset(userId)) / this.#everyMs);
      const last = this.#slots.get(userId);
      this.#slots.set(userId, slot);
      if (last !== undefined && slot !== last) this.#tick(userId);
    }
  }

  /** Spreads users across the interval, so their machines do not all start at once. */
  #offset(userId: string): number {
    return createHash("sha256").update(userId).digest().readUInt32BE(0) % this.#everyMs;
  }
}
