// What travels inside a sealed relay message. The relay never sees this.

import { utf8 } from "./b64.ts";

export interface ChatMessage {
  /**
   * "text" is something a person or the agent wrote. "hello" is sent once by
   * the PWA when onboarding finishes, to wake the agent for its first
   * conversation; it is not shown. Its text is empty, or JSON with what the
   * person said during setup: {name, user, help}.
   */
  kind: "text" | "hello";
  text: string;
  /** Milliseconds since the epoch, as claimed by the sender. */
  ts: number;
}

export function encodeChat(message: ChatMessage) {
  return utf8(JSON.stringify(message));
}

export function decodeChat(bytes: Uint8Array): ChatMessage {
  const obj: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (typeof obj !== "object" || obj === null) throw new Error("bad chat message");
  const { kind, text, ts } = obj as Record<string, unknown>;
  if (kind !== "text" && kind !== "hello") throw new Error("bad chat message kind");
  if (typeof text !== "string" || typeof ts !== "number") throw new Error("bad chat message");
  return { kind, text, ts };
}
