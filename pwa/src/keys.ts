// Every key is derived from a passkey PRF output with HKDF. Nothing here is
// stored: callers hold the results in memory for as long as a screen needs.

import { sha256, toB64u, utf8 } from "../../shared/b64.ts";

async function hkdf(secret: Uint8Array, info: string): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", Uint8Array.from(secret), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: utf8(info) },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export interface SessionKeys {
  /** Seals everything on the relay. */
  chatKey: Uint8Array<ArrayBuffer>;
  /** Bearer token for the PWA's side of the relay. */
  relayToken: string;
}

export interface OwnerKeys {
  /** Ed25519 seed: the only identity that can open the Bunker and Perimeter. */
  ownerKey: Uint8Array<ArrayBuffer>;
  workspaceKey: Uint8Array<ArrayBuffer>;
}

export async function deriveSessionKeys(prfSession: Uint8Array): Promise<SessionKeys> {
  return {
    chatKey: await hkdf(prfSession, "djinn/chat-key/v1"),
    relayToken: toB64u(await hkdf(prfSession, "djinn/relay-token/v1")),
  };
}

export async function deriveOwnerKeys(prfOwner: Uint8Array): Promise<OwnerKeys> {
  return {
    ownerKey: await hkdf(prfOwner, "djinn/owner-key/v1"),
    workspaceKey: await hkdf(prfOwner, "djinn/workspace-key/v1"),
  };
}

/** What the keykeeper stores in place of the relay token. */
export async function relayTokenHash(token: string): Promise<string> {
  return toB64u(await sha256(utf8(token)));
}
