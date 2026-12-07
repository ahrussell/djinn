// The name the user gives their Djinni. It is chosen on the welcome screen,
// before any account exists, so it lives in its own slot; once onboarding is
// done the chat screen tells the agent, once per account.

import type { KeyValue } from "./devpasskey.ts";

const NAME_SLOT = "djinn.name";
/** The account whose agent has been told the name, and the name it was told. */
const TOLD_SLOT = "djinn.name.told";
export const MAX_NAME = 24;

/**
 * A name as plain text on one line: control characters and line breaks become
 * spaces, invisible formatting (direction overrides and the like) is dropped,
 * runs of whitespace collapse, and at most MAX_NAME characters are kept. The
 * joiners that scripts and emoji are built with stay. It is only ever put on
 * the page as text, never as markup.
 */
export function cleanName(raw: string): string {
  const flat = raw
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/(?![\u200C\u200D])[\p{Cf}\p{Co}\p{Cs}\p{Cn}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  // Counted as a reader would count them, so no character is cut in half.
  const characters = typeof Intl.Segmenter === "function" ? Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(flat), (part) => part.segment) : Array.from(flat);
  return characters.slice(0, MAX_NAME).join("").trim();
}

export function loadName(storage: KeyValue): string {
  try {
    return cleanName(storage.getItem(NAME_SLOT) ?? "");
  } catch {
    return "";
  }
}

/** Saves the cleaned name and returns it. An empty name clears it. */
export function saveName(storage: KeyValue, raw: string): string {
  const name = cleanName(raw);
  if (name) storage.setItem(NAME_SLOT, name);
  else storage.removeItem(NAME_SLOT);
  return name;
}

export function forgetName(storage: KeyValue): void {
  storage.removeItem(NAME_SLOT);
  storage.removeItem(TOLD_SLOT);
  storage.removeItem("djinn.intro");
}

const told = (userId: string, name: string) => JSON.stringify([userId, name]);

/** The message that tells the agent its name, or null if this account's agent already knows it. */
export function nameToTell(storage: KeyValue, userId: string): string | null {
  const name = loadName(storage);
  if (!name || storage.getItem(TOLD_SLOT) === told(userId, name)) return null;
  return `Your name is ${name}.`;
}

export function markNameTold(storage: KeyValue, userId: string): void {
  const name = loadName(storage);
  if (name) storage.setItem(TOLD_SLOT, told(userId, name));
}

// --- What the person says while their Djinni is being set up -----------------

const INTRO_SLOT = "djinn.intro";
export const MAX_HELP = 600;

export interface Intro {
  /** What the Djinni should call them. */
  user: string;
  /** What they want its help with, in their own words. */
  help: string;
}

/** Free text on a few lines: the same cleaning as a name, but line breaks become spaces and more is kept. */
export function cleanHelp(raw: string): string {
  return raw
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/(?![‌‍])[\p{Cf}\p{Co}\p{Cs}\p{Cn}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_HELP)
    .trim();
}

export function loadIntro(storage: KeyValue): Intro {
  try {
    const saved = JSON.parse(storage.getItem(INTRO_SLOT) ?? "{}") as Partial<Intro> | null;
    return { user: cleanName(typeof saved?.user === "string" ? saved.user : ""), help: cleanHelp(typeof saved?.help === "string" ? saved.help : "") };
  } catch {
    return { user: "", help: "" };
  }
}

export function saveIntro(storage: KeyValue, intro: Partial<Intro>): Intro {
  const next = { ...loadIntro(storage), ...intro };
  const clean = { user: cleanName(next.user), help: cleanHelp(next.help) };
  storage.setItem(INTRO_SLOT, JSON.stringify(clean));
  return clean;
}

/**
 * What the agent is told when it first wakes: the name it was given, and the
 * setup answers. Sent inside the sealed "hello", never shown in the thread.
 * Empty when there is nothing to tell.
 */
export function firstWords(storage: KeyValue): string {
  const name = loadName(storage);
  const { user, help } = loadIntro(storage);
  if (!name && !user && !help) return "";
  return JSON.stringify({ name, user, help });
}

/** Once the agent has been told: the name counts as told, and the answers are dropped. */
export function firstWordsSent(storage: KeyValue, userId: string): void {
  markNameTold(storage, userId);
  storage.removeItem(INTRO_SLOT);
}
