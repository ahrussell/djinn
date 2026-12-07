// The challenge a passkey signs to re-arm the keykeeper after a reboot. It
// binds the keykeeper's nonce to the exact keys being sent, so an assertion
// cannot be replayed to install different keys.

import { concat, sha256, utf8 } from "./b64.ts";

export interface ArmKeys {
  ownerKey: Uint8Array;
  workspaceKey: Uint8Array;
}

export async function armChallenge(nonce: Uint8Array, keys: ArmKeys) {
  const keyDigest = await sha256(concat(keys.ownerKey, keys.workspaceKey));
  return sha256(concat(utf8("djinn/arm/v2\n"), nonce, keyDigest));
}
