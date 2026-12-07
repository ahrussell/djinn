// Wrapping a key for one recipient, so it can be carried by a party that
// must not read it. The chat key reaches the agent this way: the browser
// wraps it to a public key made inside the Bunker, and the keykeeper in
// between forwards bytes it cannot open.
//
// ECDH on P-256 (every browser's WebCrypto has it), HKDF-SHA-256, AES-256-GCM.
// Layout: ephemeral public key (65 bytes, uncompressed) || nonce (12) || ciphertext.
//
// This hides the key from an honest carrier. It does not authenticate the
// recipient: whoever names the public key can read what is wrapped to it.

import { concat, utf8 } from "./b64.ts";

const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;
const POINT_LEN = 65;
const NONCE_LEN = 12;

export interface WrapKeyPair {
  /** Raw uncompressed point: what the sender wraps to. */
  publicKey: Uint8Array<ArrayBuffer>;
  /** Kept by the recipient until the wrapped key has arrived. */
  privateKey: JsonWebKey;
}

export async function newWrapKey(): Promise<WrapKeyPair> {
  const pair = await crypto.subtle.generateKey(CURVE, true, ["deriveBits"]);
  return {
    publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
}

async function sharedKey(mine: CryptoKey, theirs: CryptoKey, ephemeral: Uint8Array, recipient: Uint8Array) {
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, mine, 256);
  const base = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  // Both public keys are bound in, so a wrapped key opens only for the pair it was made for.
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: concat(utf8("djinn/wrap/v1|"), ephemeral, recipient) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const importPublic = (raw: Uint8Array) => crypto.subtle.importKey("raw", Uint8Array.from(raw), CURVE, false, []);

export async function wrapFor(recipient: Uint8Array, secret: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (recipient.length !== POINT_LEN) throw new Error("bad wrap key");
  const ephemeral = await crypto.subtle.generateKey(CURVE, true, ["deriveBits"]);
  const ephemeralRaw = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const key = await sharedKey(ephemeral.privateKey, await importPublic(recipient), ephemeralRaw, recipient);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LEN));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, Uint8Array.from(secret));
  return concat(ephemeralRaw, nonce, new Uint8Array(sealed));
}

export async function unwrap(pair: WrapKeyPair, wrapped: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (wrapped.length < POINT_LEN + NONCE_LEN + 16) throw new Error("bad wrapped key");
  const ephemeralRaw = wrapped.slice(0, POINT_LEN);
  const mine = await crypto.subtle.importKey("jwk", pair.privateKey, CURVE, false, ["deriveBits"]);
  const key = await sharedKey(mine, await importPublic(ephemeralRaw), ephemeralRaw, pair.publicKey);
  const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: wrapped.slice(POINT_LEN, POINT_LEN + NONCE_LEN) }, key, wrapped.slice(POINT_LEN + NONCE_LEN));
  return new Uint8Array(opened);
}
