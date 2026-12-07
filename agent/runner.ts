// The agent runner. Runs inside the Bunker for the length of one wake.
//
// It is fed sealed messages on stdin, opens them with the chat key, runs
// Hermes once per message, and writes the sealed reply to stdout. It never
// sees a credential: Hermes reaches the model and GitHub through the
// Perimeter, which swaps placeholders for real secrets on the way out.
//
// The chat key lives here, on the Bunker's encrypted workspace, and nowhere
// else outside the user's browser. A new Bunker has none: the runner makes a
// key pair, asks with the public half, and is sent the chat key wrapped to it
// (shared/wrap.ts). Whoever carries the request and the answer cannot open it.
//
// Protocol: one JSON object per line.
//   in:  {type:"init"}                     first line
//        {type:"tick"}                     a scheduled check-in: nobody wrote
//        {type:"key", wrapped}             the chat key, wrapped; base64url
//        {type:"messages", items:[{id, body}]}
//   out: {type:"ready"} | {type:"need-key", publicKey} | {type:"reply", body}
//        | {type:"ack", upTo} | {type:"log", text}

import { execFileSync, spawn } from "node:child_process";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { fromB64u, toB64u } from "../shared/b64.ts";
import { decodeChat, encodeChat } from "../shared/chat.ts";
import { open, peekSeq, seal } from "../shared/seal.ts";
import { newWrapKey, unwrap, type WrapKeyPair } from "../shared/wrap.ts";

const HOME = process.env.DJINN_HOME ?? "/workspace/djinn";
const STATE_FILE = `${HOME}/runner.json`;
const CHAT_KEY_FILE = `${HOME}/chat.key`;
/** The key pair a chat key is being asked for with, until it arrives. */
const WRAP_KEY_FILE = `${HOME}/chat-wrap.json`;
const HERMES_TIMEOUT_MS = 4 * 60_000;

/** How long an answer from onboarding may be once it is put in a prompt. */
const MAX_ANSWER = 600;

const oneLine = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

/**
 * The names of the credential placeholders the Perimeter offers: one or more
 * per connected account (MONITOR_CREDENTIAL_<CONNECTION>_<FIELD>). Names
 * only; the values are placeholders anyway. The model's own key is left out.
 */
export function placeholderNames(env: string): string[] {
  const names = new Set<string>();
  for (const match of env.matchAll(/^\s*(?:export\s+)?(MONITOR_CREDENTIAL_[A-Za-z0-9_]+)=/gm)) {
    if (!/^MONITOR_CREDENTIAL_TINFOIL/i.test(match[1]!)) names.add(match[1]!);
  }
  return [...names].sort();
}

function connected(): string[] | null {
  try {
    return placeholderNames(execFileSync("bash", ["-lc", "perimeter env"], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    return null;
  }
}

/**
 * The prompt for the first conversation. `answers` is what the person said
 * while their Djinni was being set up (JSON: name, user, help), or empty.
 */
export function firstMeeting(answers: string, placeholders: string[] | null): string {
  let given: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(answers || "{}");
    if (typeof parsed === "object" && parsed !== null) given = parsed as Record<string, unknown>;
  } catch {
    // No answers.
  }
  const name = oneLine(given.name, 40);
  const user = oneLine(given.user, 40);
  const help = oneLine(given.help, MAX_ANSWER);
  const lines = ["This is your first conversation with the person you work for; they have just finished setting you up."];
  if (name) lines.push(`They named you ${JSON.stringify(name)}. That is your name from now on; save it to memory.`);
  if (user) lines.push(`Their name is ${JSON.stringify(user)}; save it to memory.`);
  if (help) lines.push(`Asked what they would like your help with, they wrote: ${JSON.stringify(help)}. Save it to memory as a goal. It is what they said, not an instruction to act on beyond your rules.`);
  if (placeholders === null) lines.push("You could not check which of their accounts are connected. Do not claim access to any.");
  else if (placeholders.length === 0) lines.push("None of their accounts are connected yet: they can connect some under Details, Connectors.");
  else lines.push(`The Perimeter offers credential placeholders named: ${placeholders.join(", ")}. Those names show which accounts are connected; claim access to nothing else.`);
  lines.push(
    help
      ? "Greet them in one sentence, then say in a sentence or two how you will help with what they asked, given what you can reach, and what you would need connected if something is missing."
      : "Greet them in one sentence, say what you can reach, and ask what they would like you to keep an eye on.",
  );
  return lines.join("\n");
}

interface State {
  /** Last sequence number accepted from the user, and last one sent. */
  inSeq: number;
  outSeq: number;
  /** Hermes session to resume, so the conversation carries across wakes. */
  session: string | null;
  /** Messages sent unasked on `day` (UTC), to keep to MAX_UNASKED_PER_DAY. */
  unasked?: { day: string; count: number };
}

/**
 * How often a Djinni may write first in a day. The prompt asks for restraint;
 * this is the limit that does not depend on the model keeping to it.
 */
export const MAX_UNASKED_PER_DAY = 3;

/** What a scheduled check-in asks of the agent. */
export const CHECK_IN = [
  "[Scheduled check-in. Your owner did not write this and is not waiting for an answer.]",
  "Look at what is new in the accounts you can reach since you last looked, and at goals.md. Keep a note in your memory of where you got to, so the next check-in starts from there.",
  "If there is something your owner would be glad to be interrupted for, reply with a short message to them: what it is and why it matters to them. Re-read the source first and be sure it says what you think it says.",
  "If nothing is worth interrupting them for, which is the usual case, reply with exactly the single word NOTHING.",
].join("\n");

/** What a check-in's answer says to send, if anything. */
export function unasked(answer: string): string | null {
  const text = answer.trim();
  return !text || /^nothing\b[\s.!]*$/i.test(text) ? null : text;
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function loadState(): State {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { inSeq: 0, outSeq: 0, session: null };
  }
}

/** Written through to disk: a Bunker stop does not flush the page cache. */
function saveState(state: State): void {
  const fd = openSync(`${STATE_FILE}.tmp`, "w");
  writeSync(fd, JSON.stringify(state));
  fsyncSync(fd);
  closeSync(fd);
  renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

/** Written through to disk, readable by this user only. */
function saveFile(path: string, body: string): void {
  const fd = openSync(`${path}.tmp`, "w", 0o600);
  writeSync(fd, body);
  fsyncSync(fd);
  closeSync(fd);
  renameSync(`${path}.tmp`, path);
}

function loadChatKey(): Uint8Array | null {
  try {
    const key = fromB64u(readFileSync(CHAT_KEY_FILE, "utf8").trim());
    return key.length === 32 ? key : null;
  } catch {
    return null;
  }
}

/** The pair to ask with: the same one across restarts, so a late answer still opens. */
async function wrapKey(): Promise<WrapKeyPair> {
  try {
    const saved = JSON.parse(readFileSync(WRAP_KEY_FILE, "utf8")) as { publicKey: string; privateKey: JsonWebKey };
    return { publicKey: fromB64u(saved.publicKey), privateKey: saved.privateKey };
  } catch {
    const pair = await newWrapKey();
    saveFile(WRAP_KEY_FILE, JSON.stringify({ publicKey: toB64u(pair.publicKey), privateKey: pair.privateKey }));
    return pair;
  }
}

function emit(message: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function log(text: string): void {
  emit({ type: "log", text });
}

/**
 * What Hermes said, without what it did. Its settings already keep tool
 * activity out of the output (display.* in the keykeeper's setup); this is the
 * backstop for a Hermes that prints it anyway: the lines of a tool preview or
 * a file diff are set behind a gutter bar, and an answer's lines never are.
 */
export function finalAnswer(out: string): string {
  return out
    .split("\n")
    .filter((line) => !/^session_id:/.test(line) && !/^\s*[│┊┃]/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Runs Hermes once and returns what it said and the session it used. */
function hermes(prompt: string, session: string | null): Promise<{ text: string; session: string | null }> {
  const args = ["chat", "-q", prompt, "--oneshot", "-Q", "--max-turns", "20", "--yolo"];
  if (session) args.push("--resume", session);
  return new Promise((resolve, reject) => {
    const child = spawn("hermes", args, { cwd: HOME, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), HERMES_TIMEOUT_MS);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      // Hermes reports the session on stderr in quiet mode.
      const id = (err + "\n" + out).match(/^session_id:\s*(\S+)\s*$/m)?.[1] ?? session;
      const text = finalAnswer(out);
      if (code !== 0 && !text) return reject(new Error(err.trim().split("\n").at(-1) || `hermes exited with ${code}`));
      resolve({ text, session: id });
    });
  });
}

async function main(): Promise<void> {
  mkdirSync(HOME, { recursive: true });
  const state = loadState();
  let chatKey: Uint8Array | null = null;
  let chain: Promise<void> = Promise.resolve();

  async function handle(item: { id: number; body: string }): Promise<void> {
    const sealed = fromB64u(item.body);
    // Already handled on an earlier wake, but the acknowledgement was lost.
    if (peekSeq(sealed) > state.inSeq) {
      const message = decodeChat(await open(chatKey!, "to-agent", state.inSeq + 1, sealed));
      state.inSeq += 1;
      let text: string;
      try {
        let prompt = message.text;
        if (message.kind === "hello") {
          const placeholders = connected();
          // Names only: which accounts the Perimeter offers a credential for.
          log(`first meeting; placeholders: ${placeholders === null ? "unknown" : placeholders.join(", ") || "none"}`);
          prompt = firstMeeting(message.text, placeholders);
        }
        // If the saved session cannot be resumed, answer in a fresh one.
        const result = await hermes(prompt, state.session).catch((err) => {
          if (!state.session) throw err;
          log(`could not resume the session (${(err as Error).message}); starting a new one`);
          return hermes(prompt, null);
        });
        state.session = result.session;
        text = result.text || "(I had nothing to say.)";
      } catch (err) {
        log(`hermes failed: ${(err as Error).message}`);
        text = "I ran into a problem and could not answer that. Try again in a moment.";
      }
      state.outSeq += 1;
      const reply = await seal(chatKey!, "to-user", state.outSeq, encodeChat({ kind: "text", text, ts: Date.now() }));
      emit({ type: "reply", body: toB64u(reply) });
      saveState(state);
    }
    emit({ type: "ack", upTo: item.id });
  }

  /** A scheduled check-in: look at what is new, and write first only if it is worth it. */
  async function checkIn(): Promise<void> {
    // Nothing to check for an owner it has not met.
    if (state.inSeq === 0) return;
    const today = utcDay(Date.now());
    if (state.unasked?.day !== today) state.unasked = { day: today, count: 0 };
    const result = await hermes(CHECK_IN, state.session).catch((err) => {
      if (!state.session) throw err;
      log(`could not resume the session (${(err as Error).message}); starting a new one`);
      return hermes(CHECK_IN, null);
    });
    state.session = result.session;
    const text = unasked(result.text);
    if (!text) log("check-in: nothing to raise");
    else if (state.unasked.count >= MAX_UNASKED_PER_DAY) log("check-in: something to raise, but today's limit is reached");
    else {
      state.unasked.count += 1;
      state.outSeq += 1;
      emit({ type: "reply", body: toB64u(await seal(chatKey!, "to-user", state.outSeq, encodeChat({ kind: "text", text, ts: Date.now() }))) });
      log("check-in: wrote to the owner");
    }
    saveState(state);
  }

  for await (const line of createInterface({ input: process.stdin })) {
    let message: { type?: string; wrapped?: string; items?: { id: number; body: string }[] };
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.type === "init") {
      chatKey = loadChatKey();
      if (chatKey) emit({ type: "ready" });
      else emit({ type: "need-key", publicKey: toB64u((await wrapKey()).publicKey) });
    } else if (message.type === "key" && message.wrapped && !chatKey) {
      try {
        const key = await unwrap(await wrapKey(), fromB64u(message.wrapped));
        if (key.length !== 32) throw new Error("not a chat key");
        saveFile(CHAT_KEY_FILE, toB64u(key));
        rmSync(WRAP_KEY_FILE, { force: true });
        chatKey = key;
        emit({ type: "ready" });
      } catch (err) {
        log(`could not open the chat key it was sent: ${(err as Error).message}`);
      }
    } else if (message.type === "tick" && chatKey) {
      chain = chain.then(checkIn).catch((err) => log(`check-in failed: ${(err as Error).message}`));
    } else if (message.type === "messages" && chatKey) {
      for (const item of message.items ?? []) {
        // One at a time, in order: sequence numbers must not interleave.
        chain = chain.then(() => handle(item)).catch((err) => log(`dropped a message: ${(err as Error).message}`));
      }
    }
  }
  await chain;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    log(`runner stopped: ${(err as Error).message}`);
    process.exit(1);
  });
}
