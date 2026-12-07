// Durable state: what the keykeeper writes to its encrypted volume.
//
// Nothing in `State` is secret from whoever holds the volume key. Delegations
// are passkey-signed, recovery blobs and queued messages are ciphertext, and
// the rest is public. Live owner, workspace and chat keys are deliberately
// absent from these types; they live only in `KeyStore` (keystore.ts).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Delegation } from "../../shared/delegation.ts";

export interface PasskeyRecord {
  /** base64url credential id. */
  credentialId: string;
  /** base64url DER SubjectPublicKeyInfo. */
  spki: string;
}

export interface UserRecord {
  userId: string;
  passkeys: PasskeyRecord[];
  delegation: Delegation | null;
  /** Release the user's Bunker was provisioned from; null until provisioned. */
  bunkerRelease: string | null;
  /**
   * base64url. The Tinfoil client state for this user's Bunker, sealed under
   * their workspace key (vault.ts). Absent until provisioned in enclave mode.
   */
  vault?: string;
  /** base64url SHA-256 of each relay bearer token. */
  pwaTokenHash: string;
  agentTokenHash: string;
  /** Recovery blobs, opaque ciphertext keyed by recovery method. */
  recoveryBlobs: Record<string, string>;
  pushEndpoint: string | null;
  /** Awake minutes granted on `day` (UTC, YYYY-MM-DD). */
  budget: { day: string; minutes: number };
}

export interface QueueItem {
  id: number;
  /** base64url opaque bytes. */
  body: string;
}

export interface Queue {
  nextId: number;
  items: QueueItem[];
}

export interface State {
  users: Record<string, UserRecord>;
  /** Keyed by `${userId}/${direction}`. */
  queues: Record<string, Queue>;
  /** The key notifications are signed with (push.ts). Made on first use. */
  vapid?: { publicKey: string; privateJwk: import("node:crypto").JsonWebKey };
}

export interface Store {
  load(): State;
  save(state: State): void;
}

function emptyState(): State {
  return { users: {}, queues: {} };
}

export class MemoryStore implements Store {
  #json = JSON.stringify(emptyState());
  load(): State {
    return JSON.parse(this.#json);
  }
  save(state: State): void {
    this.#json = JSON.stringify(state);
  }
}

/** One JSON file, replaced atomically. Enough for a single-user PoC. */
export class FileStore implements Store {
  #path: string;
  constructor(dataDir: string) {
    this.#path = join(dataDir, "state.json");
  }
  load(): State {
    try {
      return JSON.parse(readFileSync(this.#path, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw err;
    }
  }
  save(state: State): void {
    mkdirSync(dirname(this.#path), { recursive: true });
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, this.#path);
  }
}

/** The loaded state plus a way to persist it. Shared by both modules. */
export class Db {
  state: State;
  #store: Store;
  constructor(store: Store) {
    this.#store = store;
    this.state = store.load();
  }
  commit(): void {
    this.#store.save(this.state);
  }
}
