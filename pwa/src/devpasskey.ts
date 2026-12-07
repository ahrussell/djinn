// A software passkey for local development: a P-256 key and a PRF secret
// kept in localStorage. It produces the same bytes a real authenticator
// would, so the keykeeper verifies it with its ordinary WebAuthn check.
//
// It protects nothing. The app only offers it on localhost against a
// keykeeper running the fake Bunker.

import { concat, fromB64u, sha256, toB64u, utf8 } from "../../shared/b64.ts";
import {
  PasskeyError,
  PRF_OWNER,
  PRF_SESSION,
  type Asserted,
  type Authenticator,
  type Created,
  type GetOptions,
  type PrfOutputs,
} from "./passkey.ts";

interface Stored {
  credentialId: string;
  pkcs8: string;
  prfSecret: string;
}

export interface KeyValue {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const SLOT = "djinn.devpasskey";

/** Raw r||s (what WebCrypto returns) to the DER form WebAuthn carries. */
function derSignature(raw: Uint8Array): Uint8Array {
  const int = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    const body = bytes.slice(i);
    const padded = body[0]! & 0x80 ? concat(new Uint8Array([0]), body) : body;
    return concat(new Uint8Array([0x02, padded.length]), padded);
  };
  const r = int(raw.slice(0, 32));
  const s = int(raw.slice(32));
  return concat(new Uint8Array([0x30, r.length + s.length]), r, s);
}

export class DevAuthenticator implements Authenticator {
  readonly kind = "dev";
  #storage: KeyValue;
  #origin: string;
  #rpId: string;

  constructor(storage: KeyValue, origin: string, rpId: string) {
    this.#storage = storage;
    this.#origin = origin;
    this.#rpId = rpId;
  }

  exists(): boolean {
    return this.#storage.getItem(SLOT) !== null;
  }

  forget(): void {
    this.#storage.removeItem(SLOT);
  }

  async create(): Promise<Created> {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const stored: Stored = {
      credentialId: toB64u(crypto.getRandomValues(new Uint8Array(16))),
      pkcs8: toB64u(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))),
      prfSecret: toB64u(crypto.getRandomValues(new Uint8Array(32))),
    };
    this.#storage.setItem(SLOT, JSON.stringify(stored));
    return {
      credentialId: stored.credentialId,
      spki: new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)),
      prf: await this.#prf(stored, true),
    };
  }

  async get(options: GetOptions): Promise<Asserted> {
    const text = this.#storage.getItem(SLOT);
    if (!text) throw new PasskeyError("There is no development passkey in this browser.");
    const stored = JSON.parse(text) as Stored;
    if (options.credentialId && options.credentialId !== stored.credentialId) {
      throw new PasskeyError("The development passkey in this browser belongs to a different account.");
    }
    const challenge = options.challenge ?? crypto.getRandomValues(new Uint8Array(32));
    const clientDataJSON = utf8(
      JSON.stringify({ type: "webauthn.get", challenge: toB64u(challenge), origin: this.#origin, crossOrigin: false }),
    );
    // rpIdHash || flags (user present + user verified) || signature counter
    const authenticatorData = concat(await sha256(utf8(this.#rpId)), new Uint8Array([0x05, 0, 0, 0, 0]));
    const key = await crypto.subtle.importKey("pkcs8", fromB64u(stored.pkcs8), { name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
    ]);
    const signed = concat(authenticatorData, await sha256(clientDataJSON));
    const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, signed));
    return {
      credentialId: stored.credentialId,
      assertion: { authenticatorData, clientDataJSON, signature: derSignature(raw) },
      prf: await this.#prf(stored, options.owner === true),
    };
  }

  async #prf(stored: Stored, owner: boolean): Promise<PrfOutputs> {
    const key = await crypto.subtle.importKey("raw", fromB64u(stored.prfSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = async (input: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.sign("HMAC", key, input));
    return { session: await mac(PRF_SESSION), owner: owner ? await mac(PRF_OWNER) : undefined };
  }
}
