// Verifies a WebAuthn assertion (a passkey signature) against a public key
// registered at enrolment. Only what the keykeeper needs: no attestation, no
// CBOR. The PWA sends the public key in SPKI form, which browsers provide
// directly from `AuthenticatorAttestationResponse.getPublicKey()`.

import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { toB64u } from "../../shared/b64.ts";

export interface Assertion {
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  signature: Uint8Array;
}

export interface Expectation {
  /** Registered public key, DER-encoded SubjectPublicKeyInfo. */
  spki: Uint8Array;
  /** Raw challenge bytes the assertion must have signed. */
  challenge: Uint8Array;
  /** Origin of the PWA, e.g. https://djinn.example. */
  origin: string;
  /** Relying party id, e.g. djinn.example. */
  rpId: string;
}

export class WebAuthnError extends Error {}

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;

function sha256(data: Uint8Array) {
  return createHash("sha256").update(data).digest();
}

/** Throws WebAuthnError unless the assertion is valid for the expectation. */
export function verifyAssertion(assertion: Assertion, expected: Expectation): void {
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    clientData = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(assertion.clientDataJSON));
  } catch {
    throw new WebAuthnError("clientDataJSON is not valid JSON");
  }
  if (clientData.type !== "webauthn.get") throw new WebAuthnError("not an assertion");
  if (clientData.challenge !== toB64u(expected.challenge)) throw new WebAuthnError("challenge mismatch");
  if (clientData.origin !== expected.origin) throw new WebAuthnError("origin mismatch");
  if (clientData.crossOrigin === true) throw new WebAuthnError("cross-origin assertion");

  const authData = assertion.authenticatorData;
  if (authData.length < 37) throw new WebAuthnError("authenticatorData too short");
  if (!timingSafeEqual(authData.subarray(0, 32), sha256(new TextEncoder().encode(expected.rpId)))) {
    throw new WebAuthnError("relying party mismatch");
  }
  const flags = authData[32]!;
  if (!(flags & FLAG_USER_PRESENT)) throw new WebAuthnError("user not present");
  if (!(flags & FLAG_USER_VERIFIED)) throw new WebAuthnError("user not verified");
  // The signature counter is ignored: synced passkeys report zero.

  let key;
  try {
    key = createPublicKey({ key: Buffer.from(expected.spki), format: "der", type: "spki" });
  } catch {
    throw new WebAuthnError("unreadable public key");
  }
  const signed = Buffer.concat([authData, sha256(assertion.clientDataJSON)]);
  let ok = false;
  try {
    if (key.asymmetricKeyType === "ec" || key.asymmetricKeyType === "rsa") {
      ok = verify("sha256", signed, key, assertion.signature);
    } else if (key.asymmetricKeyType === "ed25519") {
      ok = verify(null, signed, key, assertion.signature);
    } else {
      throw new WebAuthnError(`unsupported key type ${key.asymmetricKeyType}`);
    }
  } catch (err) {
    if (err instanceof WebAuthnError) throw err;
    ok = false;
  }
  if (!ok) throw new WebAuthnError("bad signature");
}
