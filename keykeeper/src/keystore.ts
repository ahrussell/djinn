// Live keys, held in memory only: what it takes to start and open a user's
// Bunker. The chat key is not among them: it goes from the browser to the
// Bunker wrapped (shared/wrap.ts), and the keykeeper never has it. A keykeeper reboot empties this, and each
// user's next sign-in re-arms it. Only the key-release module holds a
// reference to a KeyStore; the relay module never does.

export interface LiveKeys {
  ownerKey: Uint8Array;
  workspaceKey: Uint8Array;
}

export class KeyStore {
  #keys = new Map<string, LiveKeys>();

  put(userId: string, keys: LiveKeys): void {
    this.drop(userId);
    this.#keys.set(userId, {
      ownerKey: Uint8Array.from(keys.ownerKey),
      workspaceKey: Uint8Array.from(keys.workspaceKey),
    });
  }

  get(userId: string): LiveKeys | undefined {
    return this.#keys.get(userId);
  }

  has(userId: string): boolean {
    return this.#keys.has(userId);
  }

  drop(userId: string): void {
    const keys = this.#keys.get(userId);
    if (!keys) return;
    keys.ownerKey.fill(0);
    keys.workspaceKey.fill(0);
    this.#keys.delete(userId);
  }
}
