// The recovery phrase: 128 random bits as twelve BIP39 words. The last word
// carries a 4-bit checksum, so a mistyped or misordered word is caught. It
// is not a wallet seed: it only wraps the recovery blob (docs/design.md
// section 4).

import { concat, fromB64u, sha256, toB64u, utf8 } from "../../shared/b64.ts";
import { WORDS } from "./wordlist.ts";

export { WORDS };

async function wordsFor(entropy: Uint8Array<ArrayBuffer>): Promise<string[]> {
  const checksum = (await sha256(entropy))[0]! >> 4;
  let bits = "";
  for (const byte of entropy) bits += byte.toString(2).padStart(8, "0");
  bits += checksum.toString(2).padStart(4, "0");
  const words: string[] = [];
  for (let i = 0; i < bits.length; i += 11) words.push(WORDS[parseInt(bits.slice(i, i + 11), 2)]!);
  return words;
}

export function generatePhrase(): Promise<string[]> {
  return wordsFor(crypto.getRandomValues(new Uint8Array(16)));
}

export function normaliseWord(text: string): string {
  return text.trim().toLowerCase();
}

/** True if these are twelve list words with a correct checksum. */
export async function isValidPhrase(words: string[]): Promise<boolean> {
  if (words.length !== 12) return false;
  let bits = "";
  for (const word of words) {
    const index = WORDS.indexOf(normaliseWord(word));
    if (index < 0) return false;
    bits += index.toString(2).padStart(11, "0");
  }
  const entropy = new Uint8Array(16);
  for (let i = 0; i < 16; i++) entropy[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  return (await wordsFor(entropy)).join(" ") === words.map(normaliseWord).join(" ");
}

// --- The recovery blob ------------------------------------------------------

export interface RecoveryPayload {
  userId: string;
  ownerKey: Uint8Array;
  workspaceKey: Uint8Array;
  chatKey: Uint8Array;
}

// The phrase has 128 bits of entropy, so key stretching adds nothing against
// guessing. PBKDF2 is used because it is built into every browser.
const KDF_ROUNDS = 100_000;

async function wrappingKey(words: string[]): Promise<CryptoKey> {
  const phrase = utf8(words.map(normaliseWord).join(" "));
  const material = await crypto.subtle.importKey("raw", phrase, "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: utf8("djinn/recovery-phrase/v1"), iterations: KDF_ROUNDS },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const AAD = utf8("djinn/recovery-blob/v1");

/** Encrypts the account's keys to the phrase. The keykeeper stores the result. */
export async function wrapRecovery(words: string[], payload: RecoveryPayload): Promise<string> {
  const plain = utf8(
    JSON.stringify({
      userId: payload.userId,
      ownerKey: toB64u(payload.ownerKey),
      workspaceKey: toB64u(payload.workspaceKey),
      chatKey: toB64u(payload.chatKey),
    }),
  );
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: AAD }, await wrappingKey(words), plain);
  return toB64u(concat(nonce, new Uint8Array(sealed)));
}

export async function unwrapRecovery(words: string[], blob: string): Promise<RecoveryPayload> {
  const bytes = fromB64u(blob);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: AAD },
    await wrappingKey(words),
    bytes.slice(12),
  );
  const obj = JSON.parse(new TextDecoder().decode(plain)) as Record<string, string>;
  return {
    userId: obj.userId!,
    ownerKey: fromB64u(obj.ownerKey!),
    workspaceKey: fromB64u(obj.workspaceKey!),
    chatKey: fromB64u(obj.chatKey!),
  };
}
