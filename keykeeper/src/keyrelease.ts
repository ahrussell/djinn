// Key release: the keykeeper's reason to exist. It holds each user's live
// keys and will start and unlock their Bunker only under a delegation their
// passkey signed. See docs/design.md section 4.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { concat, fromB64u, toB64u, utf8 } from "../../shared/b64.ts";
import { delegationChallenge, parseDelegation, type Delegation } from "../../shared/delegation.ts";
import type { BunkerController } from "./bunker.ts";
import type { KeyStore, LiveKeys } from "./keystore.ts";
import { hashToken } from "./relay.ts";
import type { Db, UserRecord } from "./store.ts";
import { verifyAssertion, type Assertion } from "./webauthn.ts";

export interface Clock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface Config {
  /** Origin and relying party id of the PWA, for passkey verification. */
  origin: string;
  rpId: string;
  /** If set, `enrol` requires this token. Keeps strangers off a PoC deployment. */
  enrolToken: string | null;
}

export class KeyReleaseError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type WakeResult =
  | "started"
  | "already-awake"
  | "unknown-user"
  | "no-delegation"
  | "delegation-expired"
  | "not-armed"
  | "budget-exhausted"
  | "wrong-release"
  | "bunker-error";

export interface EnrolRequest {
  enrolToken?: string;
  credentialId: string;
  spki: Uint8Array;
  keys: LiveKeys;
  /** base64url SHA-256 of the relay token the PWA derives from the passkey. */
  pwaTokenHash: string;
}

const CHALLENGE_TTL_MS = 5 * 60_000;
/** How long a Perimeter settings panel stays open before it is closed for the user. */
const PANEL_MINUTES = 20;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

function checkKeys(keys: LiveKeys): void {
  if (keys.ownerKey.length !== 32) throw new KeyReleaseError(400, "owner key must be a 32-byte Ed25519 seed");
  if (keys.workspaceKey.length < 16) throw new KeyReleaseError(400, "workspace key too short");
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Challenge the passkey signs to re-arm: binds the server nonce to the exact keys sent. */
export function armChallenge(nonce: Uint8Array, keys: LiveKeys): Uint8Array {
  const keyDigest = createHash("sha256")
    .update(concat(keys.ownerKey, keys.workspaceKey))
    .digest();
  return createHash("sha256").update(concat(utf8("djinn/arm/v2\n"), nonce, keyDigest)).digest();
}

export class KeyRelease {
  #db: Db;
  #keys: KeyStore;
  #bunker: BunkerController;
  #clock: Clock;
  #config: Config;
  #challenges = new Map<string, { nonce: Uint8Array; expires: number }>();
  /** Users whose Bunker is starting or running, with the stop timer once set. */
  #awake = new Map<string, unknown>();
  /** How each user's most recent wake attempt ended, for the PWA to show. */
  #lastWake = new Map<string, { result: WakeResult; detail: string; at: number }>();
  /** Open Perimeter panels by session token, each with its closing timer. */
  #panels = new Map<string, { userId: string; port: number; expires: number; timer: unknown }>();
  /** The timer that lets go of each user's keys when their delegation ends. */
  #expiry = new Map<string, unknown>();

  constructor(db: Db, keys: KeyStore, bunker: BunkerController, clock: Clock, config: Config) {
    this.#db = db;
    this.#keys = keys;
    this.#bunker = bunker;
    this.#clock = clock;
    this.#config = config;
  }

  /** Registers a passkey and its keys. Returns the token the agent uses on the relay. */
  enrol(req: EnrolRequest): { userId: string; agentRelayToken: string } {
    const required = this.#config.enrolToken;
    if (required !== null) {
      const given = Buffer.from(req.enrolToken ?? "");
      const want = Buffer.from(required);
      if (given.length !== want.length || !timingSafeEqual(given, want)) {
        throw new KeyReleaseError(403, "enrolment is closed");
      }
    }
    checkKeys(req.keys);
    if (req.spki.length === 0 || req.credentialId.length === 0) {
      throw new KeyReleaseError(400, "missing passkey");
    }
    const userId = toB64u(createHash("sha256").update(req.spki).digest()).slice(0, 22);
    if (this.#db.state.users[userId]) throw new KeyReleaseError(409, "already enrolled");

    const agentRelayToken = toB64u(randomBytes(32));
    this.#db.state.users[userId] = {
      userId,
      passkeys: [{ credentialId: req.credentialId, spki: toB64u(req.spki) }],
      delegation: null,
      bunkerRelease: null,
      pwaTokenHash: req.pwaTokenHash,
      agentTokenHash: hashToken(agentRelayToken),
      recoveryBlobs: {},
      pushEndpoint: null,
      budget: { day: utcDay(this.#clock.now()), minutes: 0 },
    };
    this.#db.commit();
    this.#keys.put(userId, req.keys);
    return { userId, agentRelayToken };
  }

  /**
   * Creates the user's Bunker and Perimeter and reports the release to put
   * in the delegation. Safe to call again: the release is remembered.
   */
  async provision(userId: string): Promise<{ bunkerRelease: string }> {
    const user = this.#user(userId);
    if (user.bunkerRelease) return { bunkerRelease: user.bunkerRelease };
    const keys = this.#keys.get(userId);
    if (!keys) throw new KeyReleaseError(409, "not armed; send the keys first");
    let release: string;
    try {
      release = (await this.#bunker.provision(userId, keys)).release;
    } catch {
      throw new KeyReleaseError(502, "could not provision the Bunker");
    }
    user.bunkerRelease = release;
    this.#db.commit();
    return { bunkerRelease: release };
  }

  /**
   * Opens the user's Perimeter settings panel for a limited time. The caller
   * has been authenticated as the user's PWA; the session token returned is
   * what the panel's own API asks for on every request.
   */
  async openPanel(userId: string): Promise<{ session: string; expires: number }> {
    this.#user(userId);
    if (!this.#bunker.openPanel) throw new KeyReleaseError(501, "this keykeeper has no Perimeter to open");
    const keys = this.#keys.get(userId);
    if (!keys) throw new KeyReleaseError(409, "not armed; send the keys first");
    let panel;
    try {
      panel = await this.#bunker.openPanel(userId, keys);
    } catch (err) {
      console.error(`panel ${userId} failed:`, (err as Error).message);
      throw new KeyReleaseError(502, "could not open the Perimeter");
    }
    const existing = this.#panels.get(panel.session);
    if (existing) this.#clock.clearTimer(existing.timer);
    const expires = this.#clock.now() + PANEL_MINUTES * MINUTE_MS;
    const timer = this.#clock.setTimer(() => void this.closePanel(userId), PANEL_MINUTES * MINUTE_MS);
    this.#panels.set(panel.session, { userId, port: panel.port, expires, timer });
    return { session: panel.session, expires };
  }

  async closePanel(userId: string): Promise<void> {
    for (const [session, panel] of this.#panels) {
      if (panel.userId !== userId) continue;
      this.#clock.clearTimer(panel.timer);
      this.#panels.delete(session);
    }
    await this.#bunker.closePanel?.(userId).catch((err) => console.error(`closing panel ${userId}:`, (err as Error).message));
  }

  /** The local port behind a panel session token, if that panel is open. */
  panelPort(session: string): number | null {
    return this.#panels.get(session)?.port ?? null;
  }

  /** The user's open panel, if any. */
  panelOf(userId: string): { port: number; session: string } | null {
    for (const [session, panel] of this.#panels) if (panel.userId === userId) return { port: panel.port, session };
    return null;
  }

  /** Any open panel: its static files are the same for every user. */
  anyPanelPort(): number | null {
    for (const panel of this.#panels.values()) return panel.port;
    return null;
  }

  /** Finds the account a passkey belongs to, for sign-in on a new device. */
  lookup(credentialId: string): { userId: string } {
    for (const user of Object.values(this.#db.state.users)) {
      if (user.passkeys.some((p) => p.credentialId === credentialId)) return { userId: user.userId };
    }
    throw new KeyReleaseError(404, "unknown passkey");
  }

  /** Stores an opaque recovery blob. The caller has already been authenticated. */
  putRecoveryBlob(userId: string, method: string, blob: string): void {
    const user = this.#user(userId);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(method)) throw new KeyReleaseError(400, "bad recovery method id");
    if (!/^[A-Za-z0-9_-]{1,4096}$/.test(blob)) throw new KeyReleaseError(400, "bad recovery blob");
    if (!(method in user.recoveryBlobs) && Object.keys(user.recoveryBlobs).length >= 8) {
      throw new KeyReleaseError(400, "too many recovery methods");
    }
    user.recoveryBlobs[method] = blob;
    this.#db.commit();
  }

  /**
   * Passes the chat key, wrapped by the PWA to the key the Bunker asked
   * with, on to the Bunker. The keykeeper cannot open it.
   */
  giveChatKey(userId: string, wrapped: Uint8Array): void {
    this.#user(userId);
    if (wrapped.length < 64 || wrapped.length > 512) throw new KeyReleaseError(400, "bad wrapped key");
    if (!this.#bunker.giveChatKey || !this.#bunker.chatKeyWanted?.(userId)) throw new KeyReleaseError(409, "no chat key is wanted");
    this.#bunker.giveChatKey(userId, wrapped);
  }

  /** A single-use nonce for the next `arm` call. */
  newChallenge(userId: string): Uint8Array {
    this.#user(userId);
    const nonce = randomBytes(32);
    this.#challenges.set(userId, { nonce, expires: this.#clock.now() + CHALLENGE_TTL_MS });
    return nonce;
  }

  /** Stores a delegation after checking the passkey signed exactly these terms. */
  async delegate(userId: string, input: unknown, credentialId: string, assertion: Assertion): Promise<Delegation> {
    const user = this.#user(userId);
    let delegation: Delegation;
    try {
      delegation = parseDelegation(input);
    } catch (err) {
      throw new KeyReleaseError(400, (err as Error).message);
    }
    if (Date.parse(delegation.not_after) <= this.#clock.now()) {
      throw new KeyReleaseError(400, "delegation already expired");
    }
    this.#verify(user, credentialId, assertion, await delegationChallenge(delegation));
    user.delegation = delegation;
    this.#db.commit();
    this.#watch(userId);
    return delegation;
  }

  /** Re-sends the live keys after a keykeeper reboot. */
  arm(userId: string, keys: LiveKeys, credentialId: string, assertion: Assertion): void {
    const user = this.#user(userId);
    checkKeys(keys);
    // Keys are held only under a delegation in force: renew it first.
    if (user.delegation && this.#expired(user.delegation)) {
      throw new KeyReleaseError(409, "delegation expired; renew it first");
    }
    const pending = this.#challenges.get(userId);
    this.#challenges.delete(userId);
    if (!pending || pending.expires < this.#clock.now()) {
      throw new KeyReleaseError(400, "no fresh challenge; request one first");
    }
    this.#verify(user, credentialId, assertion, armChallenge(pending.nonce, keys));
    this.#keys.put(userId, keys);
    this.#watch(userId);
  }

  status(userId: string): {
    armed: boolean;
    /** True from the moment a wake begins until the Bunker is stopped. */
    awake: boolean;
    /** True while the Bunker is still booting and being unlocked. */
    waking: boolean;
    /** How the last wake attempt ended, unless one is under way. */
    lastWake: { result: WakeResult; detail: string; at: number } | null;
    delegation: Delegation | null;
    bunkerRelease: string | null;
    minutesUsedToday: number;
    /**
     * Set while the awake Bunker has no chat key yet: the public key
     * (base64url) the PWA should wrap it to. See shared/wrap.ts.
     */
    chatKeyWanted: string | null;
  } {
    const user = this.#user(userId);
    return {
      armed: this.#keys.has(userId),
      awake: this.#awake.has(userId),
      waking: this.#awake.has(userId) && this.#awake.get(userId) === null,
      lastWake: this.#lastWake.get(userId) ?? null,
      delegation: user.delegation,
      bunkerRelease: user.bunkerRelease ?? null,
      minutesUsedToday: this.#budget(user).minutes,
      chatKeyWanted: this.#bunker.chatKeyWanted?.(userId) ?? null,
    };
  }

  /**
   * Starts and unlocks the user's Bunker if the delegation allows it. Takes
   * no parameters beyond the user, so an untrusted caller (cron, the relay)
   * can decide only *when* this is attempted, never what it does.
   */
  async wake(userId: string): Promise<WakeResult> {
    if (!this.#db.state.users[userId]) return "unknown-user";
    if (this.#awake.has(userId)) return "already-awake";
    const failure = { detail: "" };
    const result = await this.#wake(userId, failure);
    this.#lastWake.set(userId, { result, detail: failure.detail, at: this.#clock.now() });
    return result;
  }

  /**
   * A scheduled check-in: the same wake, under the same delegation and
   * budget, after which the agent is told nobody wrote. An agent that is
   * already awake is in a conversation and is left to it.
   */
  async tick(userId: string): Promise<WakeResult> {
    const result = await this.wake(userId);
    if (result === "started") this.#bunker.tick?.(userId);
    return result;
  }

  async #wake(userId: string, failure: { detail: string }): Promise<WakeResult> {
    const user = this.#db.state.users[userId]!;
    const delegation = user.delegation;
    if (!delegation) return "no-delegation";
    if (this.#expired(delegation)) {
      await this.#expire(userId);
      return "delegation-expired";
    }
    const keys = this.#keys.get(userId);
    if (!keys) return "not-armed";

    const budget = this.#budget(user);
    const remaining = delegation.max_awake_minutes_per_day - budget.minutes;
    const grant = Math.min(delegation.max_awake_minutes_per_wake, remaining);
    if (grant <= 0) return "budget-exhausted";

    this.#awake.set(userId, null);
    try {
      await this.#bunker.start(userId, keys);
      const attestation = await this.#bunker.attest(userId, randomBytes(32));
      if (attestation.release !== delegation.bunker_release) {
        await this.#sleep(userId);
        return "wrong-release";
      }
      await this.#bunker.unlock(userId, keys);
    } catch (err) {
      // Which step failed, not the client's output: that can name hosts and paths.
      failure.detail = (err as Error).message.split(":")[0]!.slice(0, 80);
      console.error(`wake ${userId} failed:`, (err as Error).message);
      await this.#sleep(userId);
      return "bunker-error";
    }

    // Charged in full up front: the keykeeper stops the Bunker on its own
    // timer, so the agent can neither extend nor shorten a wake.
    budget.minutes += grant;
    this.#db.commit();
    this.#awake.set(
      userId,
      this.#clock.setTimer(() => void this.#sleep(userId), grant * MINUTE_MS),
    );
    return "started";
  }

  async #sleep(userId: string): Promise<void> {
    const timer = this.#awake.get(userId);
    if (timer != null) this.#clock.clearTimer(timer);
    try {
      await this.#bunker.stop(userId);
    } catch {
      // Nothing useful to do here; the next wake will try to start it again.
    } finally {
      this.#awake.delete(userId);
    }
  }

  #expired(delegation: Delegation): boolean {
    return Date.parse(delegation.not_after) <= this.#clock.now();
  }

  /**
   * Sets the timer that drops the user's keys when their delegation ends.
   * Keys held before any delegation is signed (during onboarding) have no
   * such timer.
   */
  #watch(userId: string): void {
    const pending = this.#expiry.get(userId);
    if (pending !== undefined) this.#clock.clearTimer(pending);
    this.#expiry.delete(userId);
    const delegation = this.#db.state.users[userId]?.delegation;
    if (!delegation || !this.#keys.has(userId)) return;
    const left = Date.parse(delegation.not_after) - this.#clock.now();
    if (left <= 0) return void this.#expire(userId);
    // In steps of a day at most: a timer cannot be set further out than 2^31 ms.
    this.#expiry.set(userId, this.#clock.setTimer(() => this.#watch(userId), Math.min(left, DAY_MS)));
  }

  /** The delegation has ended: stop what is running and let go of the keys. */
  async #expire(userId: string): Promise<void> {
    const pending = this.#expiry.get(userId);
    if (pending !== undefined) this.#clock.clearTimer(pending);
    this.#expiry.delete(userId);
    // Dropped first, and zeroed: nothing below can fail in a way that keeps them.
    this.#keys.drop(userId);
    if (this.#panelOpen(userId)) await this.closePanel(userId);
    if (this.#awake.has(userId)) await this.#sleep(userId);
  }

  #panelOpen(userId: string): boolean {
    for (const panel of this.#panels.values()) if (panel.userId === userId) return true;
    return false;
  }

  #budget(user: UserRecord) {
    const today = utcDay(this.#clock.now());
    if (user.budget.day !== today) user.budget = { day: today, minutes: 0 };
    return user.budget;
  }

  #user(userId: string): UserRecord {
    const user = this.#db.state.users[userId];
    if (!user) throw new KeyReleaseError(404, "unknown user");
    return user;
  }

  #verify(user: UserRecord, credentialId: string, assertion: Assertion, challenge: Uint8Array): void {
    const passkey = user.passkeys.find((p) => p.credentialId === credentialId);
    if (!passkey) throw new KeyReleaseError(403, "unknown passkey");
    try {
      verifyAssertion(assertion, {
        spki: fromB64u(passkey.spki),
        challenge,
        origin: this.#config.origin,
        rpId: this.#config.rpId,
      });
    } catch (err) {
      throw new KeyReleaseError(403, `passkey check failed: ${(err as Error).message}`);
    }
  }
}
