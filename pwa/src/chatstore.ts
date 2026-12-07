// The conversation, as this device knows it. Messages are sealed with the
// chat key before they leave and stay sealed at rest: the log in
// localStorage is ciphertext, readable only after a passkey sign-in.

import { fromB64u, toB64u } from "../../shared/b64.ts";
import { decodeChat, encodeChat, type ChatMessage } from "../../shared/chat.ts";
import { open, peekSeq, seal, type Direction } from "../../shared/seal.ts";
import type { Keykeeper } from "./api.ts";
import type { KeyValue } from "./devpasskey.ts";

export interface Entry {
  from: "user" | "agent";
  message: ChatMessage;
}

interface Saved {
  /** Last sequence number sent, and last one accepted from the agent. */
  outSeq: number;
  inSeq: number;
  log: { direction: Direction; seq: number; body: string }[];
}

const MAX_LOG = 500;

export class ChatStore {
  #api: Keykeeper;
  #storage: KeyValue;
  #slot: string;
  #userId: string;
  #token: string;
  #chatKey: Uint8Array;
  #saved: Saved = { outSeq: 0, inSeq: 0, log: [] };
  entries: Entry[] = [];

  constructor(api: Keykeeper, storage: KeyValue, session: { userId: string; relayToken: string; chatKey: Uint8Array }) {
    this.#api = api;
    this.#storage = storage;
    this.#userId = session.userId;
    this.#token = session.relayToken;
    this.#chatKey = session.chatKey;
    this.#slot = `djinn.chat.${session.userId}`;
  }

  /** Decrypts the saved log into `entries`. */
  async load(): Promise<void> {
    try {
      this.#saved = JSON.parse(this.#storage.getItem(this.#slot) ?? "null") ?? this.#saved;
    } catch {
      // Unreadable log: start again rather than refuse to open.
    }
    this.entries = [];
    for (const item of this.#saved.log) {
      try {
        const plain = await open(this.#chatKey, item.direction, item.seq, fromB64u(item.body));
        this.entries.push({ from: item.direction === "to-agent" ? "user" : "agent", message: decodeChat(plain) });
      } catch {
        // Skip an entry this key cannot open.
      }
    }
  }

  async send(kind: ChatMessage["kind"], text: string): Promise<void> {
    const message: ChatMessage = { kind, text, ts: Date.now() };
    const seq = this.#saved.outSeq + 1;
    const sealed = await seal(this.#chatKey, "to-agent", seq, encodeChat(message));
    await this.#api.relayPush(this.#userId, this.#token, "to-agent", sealed);
    this.#saved.outSeq = seq;
    this.#record("to-agent", seq, sealed, message);
  }

  /** Fetches and opens anything the agent has sent. Returns how many arrived. */
  async receive(): Promise<number> {
    const items = await this.#api.relayPull(this.#userId, this.#token, "to-user");
    let arrived = 0;
    let lastId = 0;
    for (const item of items) {
      // Already accepted, but the acknowledgement was lost: skip it.
      if (peekSeq(item.body) > this.#saved.inSeq) {
        const seq = this.#saved.inSeq + 1;
        const message = decodeChat(await open(this.#chatKey, "to-user", seq, item.body));
        this.#saved.inSeq = seq;
        this.#record("to-user", seq, item.body, message);
        arrived += 1;
      }
      lastId = item.id;
    }
    if (lastId > 0) await this.#api.relayAck(this.#userId, this.#token, "to-user", lastId);
    return arrived;
  }

  /** True if the last thing in the conversation is from the user. */
  awaitingReply(): boolean {
    return this.entries.at(-1)?.from === "user";
  }

  #record(direction: Direction, seq: number, sealed: Uint8Array, message: ChatMessage): void {
    this.entries.push({ from: direction === "to-agent" ? "user" : "agent", message });
    this.#saved.log.push({ direction, seq, body: toB64u(sealed) });
    if (this.#saved.log.length > MAX_LOG) this.#saved.log.splice(0, this.#saved.log.length - MAX_LOG);
    this.#storage.setItem(this.#slot, JSON.stringify(this.#saved));
  }
}
