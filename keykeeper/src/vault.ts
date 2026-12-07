// The vault: the Tinfoil client state a user's Bunker cannot be opened
// without, kept as one blob sealed under that user's workspace key.
//
// The Tinfoil client creates a Bunker's storage keys itself, on the machine
// that first opens it, and keeps the only copy in files under ~/.tinfoil.
// The keykeeper's disk is memory, so those files would die with it. Instead
// they are packed, sealed with a key only the user's passkey can produce,
// and stored with the keykeeper's durable state. Without a live workspace
// key (that is, outside an armed delegation) the blob is noise.

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { concat, fromB64u, toB64u, utf8 } from "../../shared/b64.ts";

const NONCE_LEN = 12;

/** Packs the named files and directories under `root`. Missing ones are skipped. */
export function packDir(root: string, entries: string[]): Uint8Array<ArrayBuffer> {
  const files: Record<string, string> = {};
  const visit = (path: string) => {
    let stat;
    try {
      stat = statSync(path);
    } catch {
      return;
    }
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
    else if (stat.isFile()) files[relative(root, path).split(sep).join("/")] = toB64u(readFileSync(path));
  };
  for (const entry of entries) visit(join(root, entry));
  return utf8(JSON.stringify({ v: 1, files }));
}

export function unpackDir(root: string, packed: Uint8Array): void {
  const { v, files } = JSON.parse(new TextDecoder().decode(packed)) as { v: number; files: Record<string, string> };
  if (v !== 1) throw new Error("unknown vault version");
  for (const [path, body] of Object.entries(files)) {
    if (path.startsWith("/") || path.split("/").includes("..")) throw new Error("vault names a path outside its root");
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, fromB64u(body), { mode: 0o600 });
  }
}

async function key(workspaceKey: Uint8Array) {
  // The workspace key is not used directly, so that sealing the vault never
  // shares a key with anything else that key may come to protect.
  const base = await crypto.subtle.importKey("raw", Uint8Array.from(workspaceKey), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: utf8("djinn/vault-key/v1") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const aad = (userId: string) => utf8(`djinn/vault/v1|${userId}`);

export async function sealVault(workspaceKey: Uint8Array, userId: string, packed: Uint8Array<ArrayBuffer>) {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LEN));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad(userId) }, await key(workspaceKey), packed);
  return concat(nonce, new Uint8Array(ct));
}

export async function openVault(workspaceKey: Uint8Array, userId: string, sealed: Uint8Array<ArrayBuffer>) {
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: sealed.slice(0, NONCE_LEN), additionalData: aad(userId) },
    await key(workspaceKey),
    sealed.slice(NONCE_LEN),
  );
  return new Uint8Array(pt);
}
