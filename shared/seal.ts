// Sealing for messages that cross the relay. The relay stores and forwards
// these as opaque bytes; only the PWA and the agent hold the chat key.
//
// Layout: seq (8 bytes, big endian) || nonce (12 bytes) || AES-256-GCM output.
// The direction and sequence number are authenticated, so the relay cannot
// reflect a message back, forge one, or reorder them without detection.

import { concat, utf8 } from "./b64.ts";

export type Direction = "to-agent" | "to-user";

const SEQ_LEN = 8;
const NONCE_LEN = 12;

function seqBytes(seq: number) {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("invalid sequence number");
  const out = new Uint8Array(SEQ_LEN);
  new DataView(out.buffer).setBigUint64(0, BigInt(seq));
  return out;
}

function aad(direction: Direction, seq: Uint8Array) {
  return concat(utf8(`djinn/msg/v1|${direction}|`), seq);
}

function importKey(rawKey: Uint8Array) {
  if (rawKey.length !== 32) throw new Error("chat key must be 32 bytes");
  return crypto.subtle.importKey("raw", Uint8Array.from(rawKey), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(
  rawKey: Uint8Array,
  direction: Direction,
  seq: number,
  plaintext: Uint8Array<ArrayBuffer>,
) {
  const key = await importKey(rawKey);
  const seqB = seqBytes(seq);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LEN));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: aad(direction, seqB) },
    key,
    plaintext,
  );
  return concat(seqB, nonce, new Uint8Array(ct));
}

/** Sequence number claimed by a sealed message. Untrusted until `open` succeeds. */
export function peekSeq(sealed: Uint8Array): number {
  if (sealed.length < SEQ_LEN + NONCE_LEN + 16) throw new Error("sealed message too short");
  const seq = new DataView(sealed.buffer, sealed.byteOffset, SEQ_LEN).getBigUint64(0);
  if (seq > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("invalid sequence number");
  return Number(seq);
}

/**
 * Opens a message and requires it to be the one the caller expects next.
 * Callers keep the last accepted sequence number per direction.
 */
export async function open(
  rawKey: Uint8Array,
  direction: Direction,
  expectedSeq: number,
  sealed: Uint8Array<ArrayBuffer>,
) {
  const seq = peekSeq(sealed);
  if (seq !== expectedSeq) {
    throw new Error(`out-of-order message: expected ${expectedSeq}, got ${seq}`);
  }
  const key = await importKey(rawKey);
  const seqB = sealed.slice(0, SEQ_LEN);
  const nonce = sealed.slice(SEQ_LEN, SEQ_LEN + NONCE_LEN);
  const ct = sealed.slice(SEQ_LEN + NONCE_LEN);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce, additionalData: aad(direction, seqB) },
    key,
    ct,
  );
  return new Uint8Array(pt);
}
