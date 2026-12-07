// The keykeeper's durable state lives on a Tinfoil encrypted persistent
// volume, so that enrolments survive a restart or a new release. The volume
// is locked at boot; this unlocks it before anything is read or written.
//
// The key is a Tinfoil-managed secret, which means Tinfoil could read the
// volume. That is acceptable only because nothing stored there is secret
// (store.ts): it is public, passkey-signed, or ciphertext under a key the
// keykeeper holds in memory alone. Keep it that way.

import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HELPER = fileURLToPath(new URL("./unlock-volume.py", import.meta.url));

export type Ask = (operation: "u" | "i") => string;

/** Asks the volume's control socket, through the helper. */
export function controlSocket(mount: string, keyBase64: string, helper = HELPER): Ask {
  return (operation) => {
    const run = spawnSync("python3", [helper, mount, operation], { input: keyBase64, encoding: "utf8", timeout: 900_000 });
    if (run.error) throw new Error(`could not run the volume helper: ${run.error.message}`);
    if (run.status !== 0) throw new Error(`the volume helper failed (${run.signal ?? run.status}): ${run.stderr.trim().split("\n").slice(-2).join(" | ")}`);
    return run.stdout.trim();
  };
}

function writable(dir: string): boolean {
  const probe = join(dir, ".write-check");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(probe, "");
    rmSync(probe);
    return true;
  } catch {
    return false;
  }
}

/**
 * Unlocks the volume mounted at `dir`, initializing it if it is blank.
 * Initialization is refused by the enclave unless the disk is blank, so
 * trying it after a failed unlock cannot destroy an existing volume.
 * Throws unless `dir` ends up writable.
 */
export function openVolume(dir: string, ask: Ask): "unlocked" | "initialized" {
  // A helper that cannot be run or reach the socket is reported as its answer.
  const answer = (operation: "u" | "i") => {
    try {
      return ask(operation);
    } catch (err) {
      return (err as Error).message;
    }
  };
  const unlocked = answer("u");
  if (unlocked === "ok" && writable(dir)) return "unlocked";
  const made = answer("i");
  if (made === "ok" && writable(dir)) return "initialized";
  throw new Error(`the state volume would not open (unlock: ${unlocked || "no answer"}, initialize: ${made || "no answer"})`);
}
