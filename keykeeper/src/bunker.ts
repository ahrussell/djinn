// How the keykeeper controls a user's Bunker. The real implementation talks
// to Tinfoil and is blocked on milestone 0 (docs/design.md section 10,
// assumptions 1 to 3). Until then the service runs against FakeBunker.

import type { LiveKeys } from "./keystore.ts";

export interface Attestation {
  /**
   * The release the Bunker is running, in the same form as
   * `Delegation.bunker_release`. An implementation must only return this
   * after verifying the attestation document against the nonce.
   */
  release: string;
}

export interface BunkerController {
  /**
   * Creates the user's Perimeter and Bunker under their owner key if they do
   * not exist yet, and returns the release the Bunker was built from. The
   * owner key is part of the measured config, so this differs per user.
   */
  provision(userId: string, keys: LiveKeys): Promise<Attestation>;
  /** Takes the keys because a real controller needs the owner key to act at all. */
  start(userId: string, keys: LiveKeys): Promise<void>;
  attest(userId: string, nonce: Uint8Array): Promise<Attestation>;
  /** Opens an attested Bunker's workspace and starts the agent in it. */
  unlock(userId: string, keys: LiveKeys): Promise<void>;
  /**
   * The agent keeps the chat key on its own encrypted disk. Until it has
   * one it asks for it with a public key made inside the Bunker: this is
   * that key (base64url), or null when none is wanted.
   */
  chatKeyWanted?(userId: string): string | null;
  /** Hands the agent the chat key, wrapped to the key it asked with. */
  giveChatKey?(userId: string, wrapped: Uint8Array): void;
  stop(userId: string): Promise<void>;
  /**
   * Tells a running agent that this wake is a scheduled check-in: nobody
   * wrote, and it should look at what is new. Ignored by an agent that has
   * not met its owner yet.
   */
  tick?(userId: string): void;
  /**
   * Opens the Perimeter's own settings panel (connections, network policy)
   * and returns the local port it listens on and the session token its API
   * expects. Controllers without a real Perimeter leave this out.
   */
  openPanel?(userId: string, keys: LiveKeys): Promise<Panel>;
  closePanel?(userId: string): Promise<void>;
}

export interface Panel {
  port: number;
  session: string;
}

/** In-memory stand-in for tests and local development. */
export class FakeBunker implements BunkerController {
  release: string;
  calls: string[] = [];
  running = new Set<string>();
  unlocked = new Set<string>();
  failOn: "start" | "attest" | "unlock" | null = null;
  /** Absent by default, as on a controller with no real Perimeter. */
  openPanel?: (userId: string, keys: LiveKeys) => Promise<Panel>;
  closePanel?: (userId: string) => Promise<void>;
  /** Simulated provisioning time, so the PWA's progress screen can be seen. */
  provisionDelayMs: number;

  constructor(release: string, provisionDelayMs = 0) {
    this.release = release;
    this.provisionDelayMs = provisionDelayMs;
  }

  async provision(userId: string, _keys: LiveKeys): Promise<Attestation> {
    this.calls.push(`provision:${userId}`);
    if (this.provisionDelayMs > 0) await new Promise((r) => setTimeout(r, this.provisionDelayMs));
    return { release: this.release };
  }

  async start(userId: string, _keys?: LiveKeys): Promise<void> {
    this.calls.push(`start:${userId}`);
    if (this.failOn === "start") throw new Error("start failed");
    this.running.add(userId);
  }

  async attest(userId: string, _nonce: Uint8Array): Promise<Attestation> {
    this.calls.push(`attest:${userId}`);
    if (this.failOn === "attest") throw new Error("attest failed");
    return { release: this.release };
  }

  async unlock(userId: string, _keys: LiveKeys): Promise<void> {
    this.calls.push(`unlock:${userId}`);
    if (this.failOn === "unlock") throw new Error("unlock failed");
    this.unlocked.add(userId);
  }

  tick(userId: string): void {
    this.calls.push(`tick:${userId}`);
  }

  async stop(userId: string): Promise<void> {
    this.calls.push(`stop:${userId}`);
    this.running.delete(userId);
    this.unlocked.delete(userId);
  }
}
