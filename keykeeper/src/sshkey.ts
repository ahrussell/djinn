// Turns the user's 32-byte owner seed into the OpenSSH key files the Tinfoil
// client and ssh expect. The seed is derived in the PWA from the passkey, so
// the same passkey always yields the same Bunker owner identity.

import { createPrivateKey, createPublicKey } from "node:crypto";
import { concat, utf8 } from "../../shared/b64.ts";

const PKCS8_ED25519_PREFIX = Uint8Array.from(Buffer.from("302e020100300506032b657004220420", "hex"));

function u32(n: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}
const str = (bytes: Uint8Array) => concat(u32(bytes.length), bytes);

export function ed25519PublicKey(seed: Uint8Array): Uint8Array<ArrayBuffer> {
  if (seed.length !== 32) throw new Error("an Ed25519 seed is 32 bytes");
  const key = createPrivateKey({ key: Buffer.from(concat(PKCS8_ED25519_PREFIX, seed)), format: "der", type: "pkcs8" });
  const jwk = createPublicKey(key).export({ format: "jwk" });
  return Uint8Array.from(Buffer.from(jwk.x!, "base64url"));
}

export interface SshKeyFiles {
  /** Contents of the private key file (mode 0600). */
  privateKey: string;
  /** Contents of the matching .pub file. */
  publicKey: string;
}

export function opensshKeyFiles(seed: Uint8Array, comment: string): SshKeyFiles {
  const pub = ed25519PublicKey(seed);
  const type = utf8("ssh-ed25519");
  const pubBlob = concat(str(type), str(pub));
  // The check value only detects a wrong passphrase; the key is unencrypted
  // and the file must be the same every time, so it is fixed.
  const check = u32(0x646a696e);
  let inner = concat(check, check, str(type), str(pub), str(concat(seed, pub)), str(utf8(comment)));
  for (let pad = 1; inner.length % 8 !== 0; pad++) inner = concat(inner, Uint8Array.of(pad));
  const blob = concat(
    utf8("openssh-key-v1\0"),
    str(utf8("none")), // cipher
    str(utf8("none")), // kdf
    str(new Uint8Array(0)), // kdf options
    u32(1), // number of keys
    str(pubBlob),
    str(inner),
  );
  const body = Buffer.from(blob).toString("base64").replace(/(.{70})/g, "$1\n").trimEnd();
  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `ssh-ed25519 ${Buffer.from(pubBlob).toString("base64")} ${comment}\n`,
  };
}
