import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { toB64u } from "../../shared/b64.ts";
import type { Delegation } from "../../shared/delegation.ts";
import { FakeBunker } from "../src/bunker.ts";
import { KeyRelease, type Clock } from "../src/keyrelease.ts";
import { KeyStore, type LiveKeys } from "../src/keystore.ts";
import { hashToken, Relay } from "../src/relay.ts";
import { Db, MemoryStore, type Store } from "../src/store.ts";
import type { Assertion } from "../src/webauthn.ts";

export const ORIGIN = "https://djinn.test";
export const RP_ID = "djinn.test";
export const RELEASE = "tinfoilsh/confidential-agent-sandbox@v1@sha256:abc";
export const START = Date.parse("2026-12-06T12:00:00Z");
export const PWA_TOKEN = "pwa-relay-token";

export interface TestPasskey {
  credentialId: string;
  spki: Uint8Array;
  privateKey: KeyObject;
}

export function makePasskey(credentialId = "cred-1"): TestPasskey {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { credentialId, spki: new Uint8Array(publicKey.export({ format: "der", type: "spki" })), privateKey };
}

export interface AssertOptions {
  origin?: string;
  rpId?: string;
  flags?: number;
  type?: string;
}

/** Produces what a browser returns from navigator.credentials.get(). */
export function signAssertion(passkey: TestPasskey, challenge: Uint8Array, opts: AssertOptions = {}): Assertion {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: opts.type ?? "webauthn.get",
      challenge: toB64u(challenge),
      origin: opts.origin ?? ORIGIN,
      crossOrigin: false,
    }),
  );
  const authenticatorData = Buffer.concat([
    createHash("sha256").update(opts.rpId ?? RP_ID).digest(),
    Buffer.from([opts.flags ?? 0x05]),
    Buffer.alloc(4),
  ]);
  const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
  return { authenticatorData, clientDataJSON, signature: sign("sha256", signed, passkey.privateKey) };
}

export class FakeClock implements Clock {
  time = START;
  #timers: { at: number; fn: () => void }[] = [];
  now(): number {
    return this.time;
  }
  setTimer(fn: () => void, ms: number): unknown {
    const timer = { at: this.time + ms, fn };
    this.#timers.push(timer);
    return timer;
  }
  clearTimer(handle: unknown): void {
    this.#timers = this.#timers.filter((t) => t !== handle);
  }
  /** Moves time forward and fires timers that came due, then lets them settle. */
  async advance(ms: number): Promise<void> {
    this.time += ms;
    const due = this.#timers.filter((t) => t.at <= this.time);
    this.#timers = this.#timers.filter((t) => t.at > this.time);
    for (const t of due) t.fn();
    await settle();
  }
}

export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

export function makeKeys(): LiveKeys {
  return {
    ownerKey: crypto.getRandomValues(new Uint8Array(32)),
    workspaceKey: crypto.getRandomValues(new Uint8Array(32)),
  };
}

export function makeDelegation(overrides: Partial<Delegation> = {}): Delegation {
  return {
    bunker_release: RELEASE,
    max_awake_minutes_per_day: 30,
    max_awake_minutes_per_wake: 10,
    not_after: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

/** A whole keykeeper on a given store, as it would be after a (re)boot. */
export function boot(store: Store = new MemoryStore(), clock = new FakeClock(), enrolToken: string | null = null) {
  const db = new Db(store);
  const keys = new KeyStore();
  const bunker = new FakeBunker(RELEASE);
  const keyRelease = new KeyRelease(db, keys, bunker, clock, { origin: ORIGIN, rpId: RP_ID, enrolToken });
  const wakes: string[] = [];
  const relay = new Relay(db, (userId) => {
    wakes.push(userId);
    void keyRelease.wake(userId);
  });
  return { store, db, keys, bunker, clock, keyRelease, relay, wakes };
}

export function enrol(kk: ReturnType<typeof boot>, passkey = makePasskey(), keys = makeKeys()) {
  const result = kk.keyRelease.enrol({
    credentialId: passkey.credentialId,
    spki: passkey.spki,
    keys,
    pwaTokenHash: hashToken(PWA_TOKEN),
  });
  return { ...result, passkey, keys };
}
