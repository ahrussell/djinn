// Passkeys: the root of authority, and the source of every key (through the
// WebAuthn PRF extension). See docs/design.md section 4.

import { fromB64u, toB64u, utf8 } from "../../shared/b64.ts";

/** PRF inputs. The owner input is only evaluated on enrol, re-arm and connect. */
export const PRF_SESSION = utf8("djinn/session/v1");
export const PRF_OWNER = utf8("djinn/owner/v1");

export interface PrfOutputs {
  session?: Uint8Array;
  owner?: Uint8Array;
}

export interface Created {
  credentialId: string;
  /** DER SubjectPublicKeyInfo of the passkey's public key. */
  spki: Uint8Array;
  /** Some authenticators only return PRF output on sign-in, not creation. */
  prf: PrfOutputs;
}

export interface AssertionBytes {
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  signature: Uint8Array;
}

export interface Asserted {
  credentialId: string;
  assertion: AssertionBytes;
  prf: PrfOutputs;
}

export interface GetOptions {
  /** What the passkey signs. Random when only the PRF output is wanted. */
  challenge?: Uint8Array;
  /** Limit the prompt to one passkey. Omit to let the user pick. */
  credentialId?: string;
  /** Also derive the owner secret. */
  owner?: boolean;
}

export interface Authenticator {
  readonly kind: "webauthn" | "dev";
  create(): Promise<Created>;
  get(options: GetOptions): Promise<Asserted>;
}

export class PasskeyError extends Error {}

function friendly(err: unknown): PasskeyError {
  if (err instanceof PasskeyError) return err;
  const name = (err as { name?: string })?.name;
  if (name === "NotAllowedError") return new PasskeyError("The passkey prompt was dismissed or timed out.");
  if (name === "InvalidStateError") return new PasskeyError("This device already has a passkey for Djinn.");
  if (name === "SecurityError") return new PasskeyError("Passkeys are not allowed on this address.");
  return new PasskeyError((err as Error)?.message || "The passkey request failed.");
}

function prfFrom(credential: PublicKeyCredential): PrfOutputs {
  const results = (credential.getClientExtensionResults() as { prf?: { results?: { first?: ArrayBuffer; second?: ArrayBuffer } } })
    .prf?.results;
  return {
    session: results?.first ? new Uint8Array(results.first) : undefined,
    owner: results?.second ? new Uint8Array(results.second) : undefined,
  };
}

function prfInput(owner: boolean) {
  return { prf: { eval: owner ? { first: PRF_SESSION, second: PRF_OWNER } : { first: PRF_SESSION } } };
}

export class WebAuthnAuthenticator implements Authenticator {
  readonly kind = "webauthn";

  static available(): boolean {
    return typeof PublicKeyCredential !== "undefined" && !!navigator.credentials;
  }

  async create(): Promise<Created> {
    try {
      const credential = (await navigator.credentials.create({
        publicKey: {
          rp: { name: "Djinn", id: location.hostname },
          user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "Djinn", displayName: "Djinn" },
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          pubKeyCredParams: [
            { type: "public-key", alg: -7 },
            { type: "public-key", alg: -8 },
            { type: "public-key", alg: -257 },
          ],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          extensions: prfInput(true) as AuthenticationExtensionsClientInputs,
        },
      })) as PublicKeyCredential | null;
      if (!credential) throw new PasskeyError("No passkey was created.");
      const extensions = credential.getClientExtensionResults() as { prf?: { enabled?: boolean } };
      if (!extensions.prf || extensions.prf.enabled === false) {
        throw new PasskeyError(
          "This passkey provider cannot derive keys (it lacks the PRF extension), so Djinn cannot use it. " +
            "iCloud Keychain, Google Password Manager and 1Password can.",
        );
      }
      const spki = (credential.response as AuthenticatorAttestationResponse).getPublicKey();
      if (!spki) throw new PasskeyError("The passkey uses a key type this browser cannot export.");
      return { credentialId: toB64u(new Uint8Array(credential.rawId)), spki: new Uint8Array(spki), prf: prfFrom(credential) };
    } catch (err) {
      throw friendly(err);
    }
  }

  async get(options: GetOptions): Promise<Asserted> {
    try {
      const credential = (await navigator.credentials.get({
        publicKey: {
          rpId: location.hostname,
          challenge: Uint8Array.from(options.challenge ?? crypto.getRandomValues(new Uint8Array(32))),
          userVerification: "required",
          allowCredentials: options.credentialId
            ? [{ type: "public-key", id: fromB64u(options.credentialId) }]
            : undefined,
          extensions: prfInput(options.owner === true) as AuthenticationExtensionsClientInputs,
        },
      })) as PublicKeyCredential | null;
      if (!credential) throw new PasskeyError("No passkey was chosen.");
      const response = credential.response as AuthenticatorAssertionResponse;
      const prf = prfFrom(credential);
      if (!prf.session || (options.owner && !prf.owner)) {
        throw new PasskeyError("The passkey did not return the secret Djinn derives its keys from.");
      }
      return {
        credentialId: toB64u(new Uint8Array(credential.rawId)),
        assertion: {
          authenticatorData: new Uint8Array(response.authenticatorData),
          clientDataJSON: new Uint8Array(response.clientDataJSON),
          signature: new Uint8Array(response.signature),
        },
        prf,
      };
    } catch (err) {
      throw friendly(err);
    }
  }
}
