// The delegation: what the user's passkey authorises the keykeeper to do.
// Shared by the PWA (which asks the passkey to sign it) and the keykeeper
// (which verifies that signature). See docs/design.md section 4.

import { sha256, utf8 } from "./b64.ts";

export interface Delegation {
  /** Bunker image the workspace key may be released to, pinned by digest. */
  bunker_release: string;
  max_awake_minutes_per_day: number;
  max_awake_minutes_per_wake: number;
  /** ISO 8601 instant after which the keykeeper refuses to act. */
  not_after: string;
}

const FIELDS = [
  "bunker_release",
  "max_awake_minutes_per_day",
  "max_awake_minutes_per_wake",
  "not_after",
] as const;

function positiveInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`delegation.${name} must be a positive integer`);
  }
  return value;
}

/** Validates untrusted input. Rejects unknown fields so nothing unsigned rides along. */
export function parseDelegation(input: unknown): Delegation {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("delegation must be an object");
  }
  const obj = input as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!(FIELDS as readonly string[]).includes(key)) {
      throw new Error(`delegation has unknown field ${key}`);
    }
  }
  const release = obj.bunker_release;
  if (typeof release !== "string" || release.length === 0 || release.length > 512) {
    throw new Error("delegation.bunker_release must be a non-empty string");
  }
  const notAfter = obj.not_after;
  if (typeof notAfter !== "string" || Number.isNaN(Date.parse(notAfter))) {
    throw new Error("delegation.not_after must be an ISO 8601 date");
  }
  const perDay = positiveInt(obj.max_awake_minutes_per_day, "max_awake_minutes_per_day");
  const perWake = positiveInt(obj.max_awake_minutes_per_wake, "max_awake_minutes_per_wake");
  if (perWake > perDay) {
    throw new Error("delegation.max_awake_minutes_per_wake exceeds the daily budget");
  }
  return {
    bunker_release: release,
    max_awake_minutes_per_day: perDay,
    max_awake_minutes_per_wake: perWake,
    not_after: notAfter,
  };
}

/** Fixed field order and a domain prefix, so both sides hash identical bytes. */
export function canonicalDelegation(d: Delegation) {
  const ordered = FIELDS.map((f) => [f, d[f]]);
  return utf8("djinn/delegation/v1\n" + JSON.stringify(ordered));
}

/** The WebAuthn challenge the passkey signs to authorise this delegation. */
export function delegationChallenge(d: Delegation) {
  return sha256(canonicalDelegation(d));
}
