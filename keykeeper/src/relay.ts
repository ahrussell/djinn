// The relay: a two-way queue of opaque ciphertext between the PWA and the
// agent. See docs/design.md sections 3 and 6.
//
// Boundary: this module must never import keystore.ts or keyrelease.ts. Its
// only route into key release is the parameterless `wake` callback it is
// constructed with. Payloads are size-capped bytes and are never parsed.

import { createHash, timingSafeEqual } from "node:crypto";
import { fromB64u, toB64u } from "../../shared/b64.ts";
import type { Direction } from "../../shared/seal.ts";
import type { Db, QueueItem } from "./store.ts";

export type Role = "pwa" | "agent";

export class RelayError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface RelayLimits {
  maxMessageBytes: number;
  maxQueueLength: number;
}

export const DEFAULT_LIMITS: RelayLimits = { maxMessageBytes: 64 * 1024, maxQueueLength: 1000 };

/** An app that collected this recently is open and watching. */
const WATCHING_MS = 10_000;

const WRITER: Record<Direction, Role> = { "to-agent": "pwa", "to-user": "agent" };
const READER: Record<Direction, Role> = { "to-agent": "agent", "to-user": "pwa" };

export function parseDirection(text: string): Direction {
  if (text === "to-agent" || text === "to-user") return text;
  throw new RelayError(404, "unknown queue");
}

export function hashToken(token: string): string {
  return toB64u(createHash("sha256").update(token).digest());
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export class Relay {
  #db: Db;
  #wake: (userId: string) => void;
  #limits: RelayLimits;
  /** Called when the agent has written to a user whose app is not collecting. */
  #notify: (userId: string) => void;
  #now: () => number;
  /** When each user's app last collected its messages. */
  #lastRead = new Map<string, number>();

  constructor(db: Db, wake: (userId: string) => void, limits: RelayLimits = DEFAULT_LIMITS, notify: (userId: string) => void = () => {}, now: () => number = Date.now) {
    this.#db = db;
    this.#wake = wake;
    this.#limits = limits;
    this.#notify = notify;
    this.#now = now;
  }

  /** Which side of the conversation a bearer token belongs to, if either. */
  authenticate(userId: string, token: string): Role | null {
    const user = this.#db.state.users[userId];
    if (!user) return null;
    const hash = hashToken(token);
    if (sameHash(hash, user.pwaTokenHash)) return "pwa";
    if (sameHash(hash, user.agentTokenHash)) return "agent";
    return null;
  }

  push(userId: string, role: Role, direction: Direction, body: Uint8Array): number {
    if (WRITER[direction] !== role) throw new RelayError(403, "this side cannot write to that queue");
    if (body.length === 0) throw new RelayError(400, "empty message");
    if (body.length > this.#limits.maxMessageBytes) throw new RelayError(413, "message too large");
    const queue = this.#queue(userId, direction);
    if (queue.items.length >= this.#limits.maxQueueLength) throw new RelayError(429, "queue full");
    const id = queue.nextId++;
    queue.items.push({ id, body: toB64u(body) });
    this.#db.commit();
    if (direction === "to-agent") this.#wake(userId);
    // An open app collects every second or two and needs no notification.
    else if (this.#now() - (this.#lastRead.get(userId) ?? 0) > WATCHING_MS) this.#notify(userId);
    return id;
  }

  /** Items with an id greater than `after`, oldest first. Does not remove them. */
  pull(userId: string, role: Role, direction: Direction, after: number): { id: number; body: Uint8Array }[] {
    if (READER[direction] !== role) throw new RelayError(403, "this side cannot read that queue");
    if (role === "pwa") this.#lastRead.set(userId, this.#now());
    return this.#queue(userId, direction)
      .items.filter((item: QueueItem) => item.id > after)
      .map((item: QueueItem) => ({ id: item.id, body: fromB64u(item.body) }));
  }

  /** Removes items up to and including `upTo`, once the reader has processed them. */
  ack(userId: string, role: Role, direction: Direction, upTo: number): void {
    if (READER[direction] !== role) throw new RelayError(403, "this side cannot acknowledge that queue");
    const queue = this.#queue(userId, direction);
    queue.items = queue.items.filter((item: QueueItem) => item.id > upTo);
    this.#db.commit();
  }

  #queue(userId: string, direction: Direction) {
    const key = `${userId}/${direction}`;
    return (this.#db.state.queues[key] ??= { nextId: 1, items: [] });
  }
}
