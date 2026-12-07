// Entry point. Wires the two modules together. The relay is given only a
// wake callback; it never sees the KeyStore.

import { Push } from "./push.ts";
import { Scheduler } from "./scheduler.ts";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fromB64u, toB64u } from "../../shared/b64.ts";
import type { BunkerController } from "./bunker.ts";
import { DevAgent, DevBunker } from "./devagent.ts";
import { KeyRelease, systemClock } from "./keyrelease.ts";
import { KeyStore } from "./keystore.ts";
import { Relay } from "./relay.ts";
import { BUNKER_REPO, PERIMETER_REPO } from "./release.ts";
import { createKeykeeperServer } from "./server.ts";
import { Db, FileStore } from "./store.ts";
import { TinfoilBunker } from "./tinfoil.ts";
import { controlSocket, openVolume } from "./volume.ts";

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined) {
    console.error(`missing environment variable ${name}`);
    process.exit(1);
  }
  return value;
}

const mode = process.env.DJINN_BUNKER;
if (mode !== "fake" && mode !== "tinfoil") {
  console.error(
    "Set DJINN_BUNKER=fake for the in-memory stand-in with a canned agent,\n" +
      "or DJINN_BUNKER=tinfoil to drive a real Bunker through the Tinfoil CLI.",
  );
  process.exit(1);
}

const dataDir = resolve(env("DJINN_DATA_DIR", mode === "fake" ? "./data" : "./data-tinfoil"));
const origin = env("DJINN_ORIGIN", "http://localhost:5173");

// In the enclave the data directory is a locked persistent volume: open it
// before the store reads it. If it will not open, run on memory instead and
// say so (GET /config), so the failure can be seen from outside: an enclave
// has no logs to read.
let storeDir = dataDir;
let storage: { persistent: boolean; detail: string } = { persistent: mode !== "tinfoil" || !process.env.DJINN_ATTESTED, detail: "" };
const volume = process.env.DJINN_VOLUME;
if (volume) {
  const key = process.env.DJINN_VOLUME_KEY ?? "";
  delete process.env.DJINN_VOLUME_KEY;
  try {
    if (!key) throw new Error("DJINN_VOLUME_KEY is not set");
    storage = { persistent: true, detail: openVolume(dataDir, controlSocket(volume, key)) };
  } catch (err) {
    storage = { persistent: false, detail: (err as Error).message };
    storeDir = resolve(env("DJINN_FALLBACK_DATA_DIR", "/state/data"));
    console.error(`state volume ${volume}: ${storage.detail}; keeping state in memory at ${storeDir}`);
  }
  console.log(`state volume ${volume}: ${JSON.stringify(storage)}`);
}
const db = new Db(new FileStore(storeDir));

// The relay needs a wake callback and key release needs the Bunker, which
// in turn carries messages to and from the relay. `wake` is filled in once
// all three exist.
let wake: (userId: string) => void = () => {};
// Notifications carry no content, so the relay may ask for one without ever
// touching a key. The contact is the site itself: push services want an
// address for the operator, and this one names nobody.
const push = new Push(db, env("DJINN_PUSH_CONTACT", origin.startsWith("https://") ? origin : "https://djinn.invalid"));
const relay = new Relay(db, (userId) => wake(userId), undefined, (userId) => {
  push.notify(userId).then((result) => result !== "none" && console.log(`notify ${userId}: ${result}`));
});

let bunker: BunkerController;
let shutdown: () => Promise<void> = async () => {};
if (mode === "fake") {
  bunker = new DevBunker(
    env("DJINN_FAKE_RELEASE", "fake/confidential-agent-sandbox@v0@sha256:0000"),
    Number(env("DJINN_FAKE_PROVISION_MS", "2500")),
    new DevAgent(relay, dataDir),
  );
} else {
  // DJINN_ENCLAVE_HOMES switches to enclave mode: per-user Bunkers, owner
  // keys from the passkey, client state sealed in each user's vault.
  const homes = process.env.DJINN_ENCLAVE_HOMES;
  const real = new TinfoilBunker({
    bunker: env("DJINN_TINFOIL_BUNKER", "djinn-m0-agent"),
    perimeter: env("DJINN_TINFOIL_PERIMETER", "djinn-m0"),
    identity: env("DJINN_TINFOIL_IDENTITY", `${homedir()}/.djinn/m0/owner_ed25519`),
    enclave: homes
      ? {
          homes: resolve(homes),
          perimeterTag: env("DJINN_PERIMETER_TAG", "v0.1.73"),
          bunkerTag: env("DJINN_BUNKER_TAG", "v0.1.51"),
          workspaceGb: Number(env("DJINN_WORKSPACE_GB", "2")),
          registryId: env("DJINN_TINFOIL_REGISTRY_ID"),
          loginFile: process.env.DJINN_TINFOIL_LOGIN_FILE,
          loadVault: (userId) => {
            const vault = db.state.users[userId]?.vault;
            return vault ? fromB64u(vault) : null;
          },
          saveVault: (userId, sealed) => {
            const user = db.state.users[userId];
            if (!user) throw new Error("no such user");
            user.vault = toB64u(sealed);
            db.commit();
          },
        }
      : undefined,
    stateDir: `${dataDir}/tinfoil`,
    repoRoot: fileURLToPath(new URL("../..", import.meta.url)),
    relay,
    stopPerimeter: process.env.DJINN_KEEP_PERIMETER !== "1",
  });
  bunker = real;
  shutdown = () => real.stopAll();
  real.stopLeftovers().catch((err) => console.error("could not check for a running Bunker:", (err as Error).message));
}

const keyRelease = new KeyRelease(db, new KeyStore(), bunker, systemClock, {
  origin,
  rpId: env("DJINN_RP_ID", "localhost"),
  enrolToken: process.env.DJINN_ENROL_TOKEN ?? null,
});
wake = (userId) => {
  keyRelease.wake(userId).then(
    (result) => console.log(`wake ${userId}: ${result}`),
    (err) => console.error("wake failed", err),
  );
};

const port = Number(env("PORT", "8787"));
// DJINN_ATTESTED=1 is set only by the measured container config
// (tinfoil-config.yml): it tells clients this keykeeper runs in an enclave
// they are expected to verify before sending it keys. A plain local process
// says there is nothing to attest.
const attested = process.env.DJINN_ATTESTED === "1";
const host = env("DJINN_LISTEN", "127.0.0.1");
// Where sign-ins that return to this server come back to. Without it the
// request's Host header is used, which is right only with no proxy in front.
const publicUrl = process.env.DJINN_PUBLIC_URL || undefined;
// Djinn's own Google OAuth client (a "web application" client whose return
// address is <public url>/connectors/return). Without both, Google sign-in
// connectors are not offered.
const googleId = process.env.DJINN_GOOGLE_CLIENT_ID;
const googleSecret = process.env.DJINN_GOOGLE_CLIENT_SECRET;
// DJINN_TINFOIL_INFERENCE_KEY: the model key every Djinni uses, paid for by
// whoever runs this keykeeper. Without it each user brings their own.
const tinfoilKey = process.env.DJINN_TINFOIL_INFERENCE_KEY?.trim();
const clients = {
  ...(googleId && googleSecret ? { google: { id: googleId.trim(), secret: googleSecret.trim() } } : {}),
  ...(tinfoilKey ? { tinfoilKey } : {}),
};
// What each user's machines are built from. The stand-in's names can be set
// by hand, to try the PWA's "the software changed" notice locally.
const software =
  mode === "fake"
    ? {
        bunker: env("DJINN_FAKE_RELEASE", "fake/confidential-agent-sandbox@v0@sha256:0000").split("@").slice(0, 2).join("@"),
        perimeter: env("DJINN_FAKE_PERIMETER", "fake/confidential-agent-monitor@v0"),
        keykeeper: env("DJINN_FAKE_KEYKEEPER", "local/djinn@dev"),
      }
    : { bunker: `${BUNKER_REPO}@${env("DJINN_BUNKER_TAG", "v0.1.51")}`, perimeter: `${PERIMETER_REPO}@${env("DJINN_PERIMETER_TAG", "v0.1.73")}` };
// Scheduled check-ins. Every wake is charged its full length against the
// daily budget, so the default leaves room for conversation: twelve
// check-ins of ten minutes in a day of 180.
const tickMinutes = Number(env("DJINN_TICK_MINUTES", "120"));
new Scheduler(
  db,
  (userId) => {
    keyRelease.tick(userId).then(
      // Most users are not armed most of the time; that is not worth a line.
      (result) => result !== "not-armed" && console.log(`check-in ${userId}: ${result}`),
      (err) => console.error("check-in failed", err),
    );
  },
  systemClock,
  tickMinutes,
).start();
createKeykeeperServer(keyRelease, relay, { corsOrigin: origin, bunkerMode: mode, attested, publicUrl, clients, software, storage, push, tickMinutes }).listen(port, host, () => {
  console.log(`keykeeper listening on ${host}:${port} (${mode} Bunker${attested ? ", enclave" : ""}), PWA origin ${origin}`);
});

// A real Bunker bills by the hour: never leave one running behind us.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => {
    console.log("stopping");
    shutdown()
      .catch((err) => console.error("could not stop the Bunker:", (err as Error).message))
      .finally(() => process.exit(0));
  });
}
