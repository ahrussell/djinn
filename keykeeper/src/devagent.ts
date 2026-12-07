// A stand-in for the agent, for local development only. It runs inside the
// keykeeper process when the Bunker is faked, so the PWA's chat has something
// to talk to. No model is involved: replies are canned.
//
// The real agent lives in the Bunker and reaches the relay over HTTP through
// the Perimeter. This one calls the relay directly, in the agent's role, and
// gets the chat key the same way the real one does: it asks with a public
// key and is sent the chat key wrapped to it (shared/wrap.ts).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeChat, encodeChat } from "../../shared/chat.ts";
import { fromB64u, toB64u } from "../../shared/b64.ts";
import { open, seal } from "../../shared/seal.ts";
import { newWrapKey, unwrap, type WrapKeyPair } from "../../shared/wrap.ts";
import { FakeBunker } from "./bunker.ts";
import type { LiveKeys } from "./keystore.ts";
import type { Relay } from "./relay.ts";

interface Progress {
  /** Last sequence number accepted from the user, and last one sent. */
  inSeq: number;
  outSeq: number;
  notes: string[];
  /** The chat key, once received: this file stands in for the Bunker's disk. */
  chatKey?: string;
}

const POLL_MS = 400;
const THINK_MS = 900;

export class DevAgent {
  #relay: Relay;
  #file: string;
  #progress: Record<string, Progress> = {};
  #running = new Map<string, NodeJS.Timeout>();
  /** Agents started without a chat key, and the pair each asked with. */
  #asking = new Map<string, WrapKeyPair>();

  constructor(relay: Relay, dataDir: string) {
    this.#relay = relay;
    mkdirSync(dataDir, { recursive: true });
    this.#file = join(dataDir, "dev-agent.json");
    try {
      this.#progress = JSON.parse(readFileSync(this.#file, "utf8"));
    } catch {
      // First run.
    }
  }

  /** Starts the agent if it has its chat key; otherwise it asks for one. */
  async wake(userId: string): Promise<void> {
    const saved = this.#progress[userId]?.chatKey;
    if (saved) return this.start(userId, fromB64u(saved));
    this.#asking.set(userId, await newWrapKey());
  }

  wanted(userId: string): string | null {
    const pair = this.#asking.get(userId);
    return pair ? toB64u(pair.publicKey) : null;
  }

  async give(userId: string, wrapped: Uint8Array): Promise<void> {
    const pair = this.#asking.get(userId);
    if (!pair) return;
    const key = await unwrap(pair, wrapped);
    this.#asking.delete(userId);
    (this.#progress[userId] ??= { inSeq: 0, outSeq: 0, notes: [] }).chatKey = toB64u(key);
    writeFileSync(this.#file, JSON.stringify(this.#progress));
    this.start(userId, key);
  }

  start(userId: string, chatKey: Uint8Array): void {
    this.stop(userId);
    const key = Uint8Array.from(chatKey);
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      this.#tick(userId, key)
        .catch((err) => console.error("dev agent:", (err as Error).message))
        .finally(() => (busy = false));
    }, POLL_MS);
    this.#running.set(userId, timer);
  }

  /** A scheduled check-in: the stand-in always finds something to say. */
  async checkIn(userId: string): Promise<void> {
    const progress = this.#progress[userId];
    if (!progress?.chatKey || progress.inSeq === 0) return;
    progress.outSeq += 1;
    const text = "A scheduled check-in. I'm the local stand-in, so there is nothing to look at, but this is where I would tell you what is new.";
    const sealed = await seal(fromB64u(progress.chatKey), "to-user", progress.outSeq, encodeChat({ kind: "text", text, ts: Date.now() }));
    this.#relay.push(userId, "agent", "to-user", sealed);
    writeFileSync(this.#file, JSON.stringify(this.#progress));
  }

  stop(userId: string): void {
    clearInterval(this.#running.get(userId));
    this.#running.delete(userId);
    this.#asking.delete(userId);
  }

  async #tick(userId: string, chatKey: Uint8Array): Promise<void> {
    const waiting = this.#relay.pull(userId, "agent", "to-agent", 0);
    if (waiting.length === 0) return;
    const progress = (this.#progress[userId] ??= { inSeq: 0, outSeq: 0, notes: [] });
    for (const item of waiting) {
      try {
        const plain = await open(chatKey, "to-agent", progress.inSeq + 1, Uint8Array.from(item.body));
        progress.inSeq += 1;
        const message = decodeChat(plain);
        await new Promise((r) => setTimeout(r, THINK_MS));
        if (!this.#running.has(userId)) return;
        for (const text of this.#reply(progress, message.kind, message.text)) {
          progress.outSeq += 1;
          const sealed = await seal(chatKey, "to-user", progress.outSeq, encodeChat({ kind: "text", text, ts: Date.now() }));
          this.#relay.push(userId, "agent", "to-user", sealed);
        }
      } catch (err) {
        console.error("dev agent: dropping a message it could not open:", (err as Error).message);
      }
      this.#relay.ack(userId, "agent", "to-agent", item.id);
      writeFileSync(this.#file, JSON.stringify(this.#progress));
    }
  }

  #reply(progress: Progress, kind: string, text: string): string[] {
    if (kind === "hello") {
      return [
        "I'm awake. I'm a local stand-in for your Djinni: no model is running, so my replies are canned.",
        "The real one would start by asking: what should I keep an eye on for you?",
      ];
    }
    progress.notes.push(text);
    if (progress.notes.length === 1) {
      return [`Noted. I'd add this to my goals: "${text}". I'll stay quiet unless something there needs you.`];
    }
    return [`Got it (${progress.notes.length} notes so far). A real Djinni would act on that; I only echo.`];
  }
}

/** A FakeBunker whose "unlock" starts the stand-in agent, as a real unlock starts the real one. */
export class DevBunker extends FakeBunker {
  #agent: DevAgent;

  constructor(release: string, provisionDelayMs: number, agent: DevAgent) {
    super(release, provisionDelayMs);
    this.#agent = agent;
  }

  override async unlock(userId: string, keys: LiveKeys): Promise<void> {
    await super.unlock(userId, keys);
    await this.#agent.wake(userId);
  }

  chatKeyWanted(userId: string): string | null {
    return this.#agent.wanted(userId);
  }

  giveChatKey(userId: string, wrapped: Uint8Array): void {
    this.#agent.give(userId, wrapped).catch((err) => console.error("dev agent: could not open the chat key:", (err as Error).message));
  }

  tick(userId: string): void {
    this.#agent.checkIn(userId).catch((err) => console.error("dev agent: check-in failed:", (err as Error).message));
  }

  override async stop(userId: string): Promise<void> {
    this.#agent.stop(userId);
    await super.stop(userId);
  }
}
