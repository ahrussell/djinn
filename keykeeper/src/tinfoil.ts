// A BunkerController that drives real Tinfoil Bunkers through the Tinfoil
// CLI. It has two modes.
//
// Adopt mode (no `enclave` option) is the laptop demonstration: one Bunker
// and Perimeter that already exist, an owner key file on this machine, and
// storage keys the Tinfoil client keeps under ~/.tinfoil.
//
// Enclave mode is for the keykeeper running in a Tinfoil Container. Each
// user gets their own Perimeter and Bunker, created under an owner key made
// from the seed their passkey derives. The Tinfoil client's state for that
// user (the storage keys it generates, its trust pins) lives in a private
// home directory on memory-backed disk only while the user is awake, and
// otherwise only as a vault sealed under the user's workspace key
// (vault.ts). A keykeeper that is not armed for a user can therefore neither
// log in to their Bunker nor open its disk. The client signs in with the
// TINFOIL_ADMIN_KEY in the environment. (On macOS a browser login lives in
// the keychain and is not found from another home directory, so this mode
// cannot be exercised from a signed-in laptop without an admin key.)
//
// Still not the design in docs/design.md, in both modes:
//
// - The storage keys are the Tinfoil client's, sealed by us, rather than a
//   key we release to the Bunker ourselves.
// - The agent does not call the relay over HTTP through the Perimeter. The
//   keykeeper carries sealed messages to the runner over its own SSH
//   session to the Bunker. It carries ciphertext in and ciphertext out; the
//   chat key that opens it goes from the browser to the runner wrapped
//   (shared/wrap.ts) and is kept on the Bunker's own disk.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fromB64u, toB64u } from "../../shared/b64.ts";
import type { Attestation, BunkerController, Panel } from "./bunker.ts";
import type { LiveKeys } from "./keystore.ts";
import type { Relay } from "./relay.ts";
import { opensshKeyFiles } from "./sshkey.ts";
import { BUNKER_REPO, verifiedDigest } from "./release.ts";
import { openVault, packDir, sealVault, unpackDir } from "./vault.ts";

export interface EnclaveOptions {
  /** Memory-backed directory; each awake user gets a private home under it. */
  homes: string;
  /** Published release tags to create new Perimeters and Bunkers from. */
  perimeterTag: string;
  bunkerTag: string;
  workspaceGb: number;
  /**
   * The operator account's private config registry, as `tinfoil trust
   * --json` reports it. Bunker and Perimeter configs carry the owner's key,
   * so they are published per account; the client accepts a pin only from a
   * registry it has been told to expect.
   */
  registryId: string;
  /**
   * Development only: a Tinfoil CLI login file to link into each user's
   * home, so this mode can run on a signed-in laptop. In the container the
   * client signs in with TINFOIL_ADMIN_KEY instead.
   */
  loginFile?: string;
  /** Durable storage for each user's sealed vault. */
  loadVault(userId: string): Uint8Array<ArrayBuffer> | null;
  saveVault(userId: string, sealed: Uint8Array<ArrayBuffer>): void;
}

export interface TinfoilOptions {
  /** Adopt mode: the existing Bunker, Perimeter and owner identity file. */
  bunker: string;
  perimeter: string;
  identity: string;
  /** Present in enclave mode; the three fields above are then unused. */
  enclave?: EnclaveOptions;
  /** Where the pinned SSH profile is written. */
  stateDir: string;
  /** The repository root, to find the runner's sources. */
  repoRoot: string;
  relay: Relay;
  /** Stop the Perimeter as well when the Bunker sleeps. Slower wakes, lower cost. */
  stopPerimeter: boolean;
  log?: (line: string) => void;
}

const REMOTE_APP = "/workspace/djinn/app";
const REMOTE_BIN = "/workspace/djinn/bin";
/** Sources copied into the Bunker on every unlock, and where each goes. */
const RUNNER_FILES: [string, string][] = [
  ["shared/b64.ts", `${REMOTE_APP}/shared/b64.ts`],
  ["shared/seal.ts", `${REMOTE_APP}/shared/seal.ts`],
  ["shared/chat.ts", `${REMOTE_APP}/shared/chat.ts`],
  ["shared/wrap.ts", `${REMOTE_APP}/shared/wrap.ts`],
  ["agent/runner.ts", `${REMOTE_APP}/agent/runner.ts`],
  ["agent/SOUL.md", `${REMOTE_APP}/agent/SOUL.md`],
  ["agent/gh", `${REMOTE_BIN}/gh`],
  ["agent/with-perimeter", `${REMOTE_BIN}/with-perimeter`],
];
const HERMES_CONFIG: [string, string][] = [
  ["model.provider", "custom"],
  ["model.base_url", "https://inference.tinfoil.sh/v1"],
  ["model.default", "kimi-k3-1-pro"],
  // The runner sends Hermes's output to the chat: only the final answer
  // belongs there, not tool progress, file diffs or reasoning.
  ["display.inline_diffs", "false"],
  ["display.tool_progress", "off"],
  ["display.streaming", "false"],
  ["display.show_reasoning", "false"],
];
const POLL_MS = 500;

/** What the vault carries: everything the Tinfoil client keeps except its login. */
const VAULT_ENTRIES = [".tinfoil/resources", ".tinfoil/trust.json"];

/** Where one user's Bunker is and which files reach it. */
interface Site {
  userId: string;
  bunker: string;
  perimeter: string;
  identity: string;
  /** Home directory the Tinfoil client runs in. */
  home: string;
  sshConfig: string;
  knownHosts: string;
}

function run(command: string, args: string[], timeoutMs: number, home?: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env = home ? { ...process.env, HOME: home } : process.env;
    const child = execFile(command, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${command} ${args[0] ?? ""} ${args[1] ?? ""}: ${(stderr || err.message).trim().split("\n").at(-1)}`));
      else resolve({ stdout, stderr });
    });
    child.stdin?.end();
  });
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class TinfoilBunker implements BunkerController {
  #o: TinfoilOptions;
  #runners = new Map<string, { site: Site; child: ChildProcess; timer: NodeJS.Timeout; send: (message: unknown) => void }>();
  /** Enclave mode: users whose home directory is materialised right now. */
  #open = new Map<string, Site>();
  /** Their keys, to seal the vault again whenever the client's state changes. */
  #live = new Map<string, LiveKeys>();
  /** Awake agents with no chat key yet: the public key each asked with, and how to answer. */
  #wanted = new Map<string, { publicKey: string; give: (wrapped: Uint8Array) => void }>();
  /** Users whose Perimeter panel is being forwarded right now. */
  #panels = new Map<string, { site: Site; child: ChildProcess; panel: Panel }>();

  constructor(options: TinfoilOptions) {
    this.#o = options;
    mkdirSync(options.stateDir, { recursive: true });
    if (options.enclave) {
      // Nothing from a previous process is trusted or needed.
      rmSync(options.enclave.homes, { recursive: true, force: true });
      mkdirSync(options.enclave.homes, { recursive: true, mode: 0o700 });
    }
  }

  #log(line: string): void {
    (this.#o.log ?? console.log)(`[bunker] ${line}`);
  }

  #site(userId: string): Site {
    const enclave = this.#o.enclave;
    if (!enclave) {
      return {
        userId,
        bunker: this.#o.bunker,
        perimeter: this.#o.perimeter,
        identity: this.#o.identity,
        home: homedir(),
        sshConfig: join(this.#o.stateDir, "ssh.conf"),
        knownHosts: join(this.#o.stateDir, "known_hosts"),
      };
    }
    // Resource names must be DNS labels; user ids are base64url.
    const label = userId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16);
    if (label.length < 8) throw new Error("user id is too short to name a Bunker");
    const home = join(enclave.homes, label);
    return {
      userId,
      perimeter: `dj-${label}`,
      bunker: `dj-${label}-agent`,
      identity: join(home, "owner_ed25519"),
      home,
      sshConfig: join(home, "ssh.conf"),
      knownHosts: join(home, "known_hosts"),
    };
  }

  /**
   * Enclave mode: puts the user's owner key and Tinfoil client state on
   * memory-backed disk. Returns false if the user has no vault yet, that is,
   * no Bunker.
   */
  async #materialise(site: Site, keys: LiveKeys): Promise<boolean> {
    const enclave = this.#o.enclave!;
    mkdirSync(join(site.home, ".tinfoil"), { recursive: true, mode: 0o700 });
    const files = opensshKeyFiles(keys.ownerKey, "djinn-owner");
    writeFileSync(site.identity, files.privateKey, { mode: 0o600 });
    writeFileSync(`${site.identity}.pub`, files.publicKey, { mode: 0o600 });
    if (enclave.loginFile && !existsSync(join(site.home, ".tinfoil", "config.json"))) {
      symlinkSync(enclave.loginFile, join(site.home, ".tinfoil", "config.json"));
    }
    this.#open.set(site.userId, site);
    this.#live.set(site.userId, keys);
    const sealed = enclave.loadVault(site.userId);
    if (!sealed) return false;
    if (!existsSync(join(site.home, ".tinfoil", "trust.json"))) {
      unpackDir(site.home, await openVault(keys.workspaceKey, site.userId, sealed));
    }
    return true;
  }

  /**
   * The client creates a resource's storage keys the first time it opens
   * it, and nothing can recover them. So the vault is sealed again after
   * every step that may have made some.
   */
  async #saveVault(site: Site, keys: LiveKeys | undefined = this.#live.get(site.userId)): Promise<void> {
    if (!this.#o.enclave || !keys) return;
    const packed = packDir(site.home, VAULT_ENTRIES);
    this.#o.enclave!.saveVault(site.userId, await sealVault(keys.workspaceKey, site.userId, packed));
  }

  /** Enclave mode: removes the user's keys and client state from this machine. */
  #forget(site: Site): void {
    if (!this.#o.enclave) return;
    rmSync(site.home, { recursive: true, force: true });
    this.#open.delete(site.userId);
    this.#live.delete(site.userId);
  }

  #tinfoil(site: Site, args: string[], timeoutMs = 240_000) {
    return run("tinfoil", [...args, "--identity", site.identity], timeoutMs, site.home);
  }

  async #status(site: Site, kind: "bunker" | "perimeter"): Promise<Record<string, unknown>> {
    const { stdout } = await this.#tinfoil(site, [kind, "status", site[kind], "-o", "json"], 60_000);
    return JSON.parse(stdout);
  }

  /**
   * What a Bunker or Perimeter was built from. In enclave mode the control
   * plane's report is only a claim: the digest is accepted if it is the one
   * this keykeeper computes itself from the published config for the pinned
   * release and this user's owner key (release.ts). Adopt mode, the laptop
   * demonstration, takes the report as given.
   */
  async #reported(site: Site, kind: "bunker" | "perimeter"): Promise<{ release: string; digest: string; project: string }> {
    const status = await this.#status(site, kind);
    const parts = String(status.config_name ?? "").split("/").filter(Boolean);
    const digest = parts.at(-1) ?? "";
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`the ${kind}'s status does not name a config digest`);
    const enclave = this.#o.enclave;
    let release = `${status.repo}@${status.current_tag}@sha256:${digest}`;
    if (enclave) {
      const tag = kind === "bunker" ? enclave.bunkerTag : enclave.perimeterTag;
      verifiedDigest(
        { kind, tag, ownerPublicKey: readFileSync(`${site.identity}.pub`, "utf8"), workspaceGb: enclave.workspaceGb },
        { config: String(status.config ?? ""), digest },
      );
      // Named from this keykeeper's own settings, not the report's labels.
      if (kind === "bunker") release = `${BUNKER_REPO}@${tag}@sha256:${digest}`;
    }
    return {
      release,
      digest,
      // The form the Tinfoil client's --project flag and trust pins use.
      project: `${parts.slice(0, -1).join("/")}@${digest}@sha256:${digest}`,
    };
  }

  async #exists(site: Site, kind: "bunker" | "perimeter"): Promise<boolean> {
    try {
      await this.#status(site, kind);
      return true;
    } catch (err) {
      if (/not found|no such|no (container|bunker|perimeter) named|404/i.test((err as Error).message)) return false;
      throw err;
    }
  }

  /**
   * Records the configs of this user's Perimeter and Bunker in the client's
   * trust store, and stops it accepting anything else. Each digest pinned is
   * one `#reported` has recomputed from the published config.
   */
  async #pin(site: Site): Promise<void> {
    // The configs live in the account's private registry, which the client
    // must be told to trust before a pin in it counts.
    await run("tinfoil", ["trust", "add", "--registry-id", this.#o.enclave!.registryId], 60_000, site.home);
    const path = join(site.home, ".tinfoil", "trust.json");
    const trust = (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}) as { mode?: string; allow?: { pins?: string[] } };
    const pins = new Set(trust.allow?.pins ?? []);
    for (const kind of ["perimeter", "bunker"] as const) pins.add((await this.#reported(site, kind)).project);
    trust.allow = { ...trust.allow, pins: [...pins] };
    trust.mode = "frozen";
    writeFileSync(path, JSON.stringify(trust, null, 2), { mode: 0o600 });
  }

  async provision(userId: string, keys: LiveKeys): Promise<Attestation> {
    const site = this.#site(userId);
    if (!this.#o.enclave) {
      // Adopts the existing Bunker. See the note at the top of this file.
      return { release: (await this.#reported(site, "bunker")).release };
    }
    const enclave = this.#o.enclave;
    try {
      if (await this.#materialise(site, keys)) return { release: (await this.#reported(site, "bunker")).release };

      // Each step is skipped if an earlier, interrupted attempt got that far.
      if (!(await this.#exists(site, "perimeter"))) {
        this.#log(`creating Perimeter ${site.perimeter}`);
        await this.#tinfoil(site, ["perimeter", "create", site.perimeter, "--tag", enclave.perimeterTag], 420_000);
      }
      if (!(await this.#exists(site, "bunker"))) {
        this.#log(`creating Bunker ${site.bunker}`);
        await this.#tinfoil(
          site,
          ["bunker", "create", site.bunker, "--perimeter", site.perimeter, "--tag", enclave.bunkerTag, "--workspace-size", String(enclave.workspaceGb)],
          420_000,
        );
      }
      await this.#pin(site);
      // Provisioning stops here. The Bunker cannot be reached until the
      // user has done the Perimeter's first-run setup (which connections,
      // which network policy), so the first attestation, and the storage
      // keys the client creates on first open, happen at the first wake;
      // `unlock` saves the vault again to capture them.
      const { release } = await this.#reported(site, "bunker");
      await this.#saveVault(site, keys);
      this.#log(`provisioned ${release.slice(0, 80)}`);
      return { release };
    } finally {
      // Provisioning leaves nothing running and nothing on disk.
      if (existsSync(site.identity)) {
        await this.#tinfoil(site, ["perimeter", "stop", site.perimeter]).catch(() => {});
      }
      this.#forget(site);
    }
  }

  async start(userId: string, keys: LiveKeys): Promise<void> {
    const site = this.#site(userId);
    if (this.#o.enclave && !(await this.#materialise(site, keys))) throw new Error("this user has no Bunker yet");
    const perimeter = await this.#status(site, "perimeter");
    if (perimeter.status !== "running") {
      await this.#startPerimeter(site);
    }
    const bunker = await this.#status(site, "bunker");
    if (bunker.status !== "running") {
      this.#log("starting the Bunker");
      // Right after a Perimeter start the Bunker's link to it may not be up
      // yet, and the unlock step fails. The Bunker itself has booted, so the
      // attestation step that follows completes the unlock.
      await this.#tinfoil(site, ["bunker", "start", site.bunker]).catch((err) => this.#log(`start reported: ${err.message}`));
    }
    await this.#saveVault(site);
  }

  /**
   * Verifies the Bunker's attestation with the Tinfoil client and pins its
   * SSH host key. The client checks the measured config against the digests
   * pinned in its trust store and fails otherwise; it does not print the
   * digest it verified, so the reported one is checked against the pins.
   * The nonce is unused: the client supplies its own freshness.
   */
  async attest(userId: string, _nonce: Uint8Array): Promise<Attestation> {
    const site = this.#site(userId);
    let profile = "";
    for (let attempt = 1; ; attempt++) {
      try {
        profile = (await this.#tinfoil(site, ["attest-ssh", site.bunker], 120_000)).stdout;
        break;
      } catch (err) {
        if (attempt === 6) throw err;
        this.#log(`attestation not ready (${(err as Error).message}); retrying`);
        await pause(10_000);
      }
    }
    // The profile is followed by the known_hosts lines it refers to.
    const [config = "", hosts = ""] = profile.split(/^# ~\/\.ssh\/tinfoil\/.*$/m);
    writeFileSync(site.sshConfig, config.replace(/^(\s*UserKnownHostsFile) .*$/gm, `$1 ${site.knownHosts}`), { mode: 0o600 });
    writeFileSync(site.knownHosts, hosts.trimStart(), { mode: 0o600 });

    // The first attestation opens the Bunker's workspace and makes its key.
    await this.#saveVault(site);

    const { release, digest } = await this.#reported(site, "bunker");
    const trust = JSON.parse(readFileSync(join(site.home, ".tinfoil", "trust.json"), "utf8")) as { allow?: { pins?: string[] } };
    if (!trust.allow?.pins?.some((pin) => pin.endsWith(`@sha256:${digest}`))) {
      throw new Error("the Bunker's config is not one this keykeeper has pinned");
    }
    this.#log(`attested ${release.slice(0, 80)}`);
    return { release };
  }

  /** Starts the Perimeter, waiting out a stop that is still in progress. */
  async #startPerimeter(site: Site): Promise<void> {
    this.#log("starting the Perimeter");
    for (let attempt = 1; ; attempt++) {
      try {
        await this.#tinfoil(site, ["perimeter", "start", site.perimeter]);
        return;
      } catch (err) {
        if (attempt === 9 || !/wait for stop/i.test((err as Error).message)) throw err;
        await pause(10_000);
      }
    }
  }

  #ssh(site: Site, command: string, timeoutMs = 60_000) {
    return run("ssh", ["-F", site.sshConfig, "-o", "BatchMode=yes", site.bunker, command], timeoutMs, site.home);
  }

  async unlock(userId: string, keys: LiveKeys): Promise<void> {
    const site = this.#site(userId);
    // Starting may have enrolled new device keys with the client; keep them.
    if (this.#o.enclave) await this.#saveVault(site, keys);
    // Install the runner. Cheap, and it keeps the Bunker's copy current.
    await this.#ssh(site, `mkdir -p ${REMOTE_APP}/shared ${REMOTE_APP}/agent /workspace/djinn/hermes ${REMOTE_BIN}`);
    for (const [source, target] of RUNNER_FILES) {
      await run("scp", ["-F", site.sshConfig, "-q", "-p", join(this.#o.repoRoot, source), `${site.bunker}:${target}`], 60_000, site.home);
    }
    const setup = [
      `cp ${REMOTE_APP}/agent/SOUL.md /workspace/djinn/hermes/SOUL.md`,
      'eval "$(perimeter env)"',
      "export HERMES_HOME=/workspace/djinn/hermes",
      // A new Bunker's Hermes has no model yet. Point it at Tinfoil's
      // inference, which it reaches through the Perimeter's Tinfoil connection.
      ...HERMES_CONFIG.map(([key, value]) => `hermes config set ${key} ${value} >/dev/null 2>&1`),
      // A placeholder: the Perimeter swaps in the real key on the way out.
      'export OPENAI_API_KEY="$TINFOIL_API_KEY"',
      `exec node ${REMOTE_APP}/agent/runner.ts`,
    ].join("; ");
    const child = spawn("ssh", ["-F", site.sshConfig, "-o", "BatchMode=yes", site.bunker, `bash -lc '${setup}'`], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, HOME: site.home },
    });
    const send = (message: unknown) => child.stdin!.write(JSON.stringify(message) + "\n");

    // Messages are carried to the agent only once it has its chat key.
    let lastSent = 0;
    let delivering = false;
    const delivery = setInterval(() => {
      if (!delivering) return;
      const items = this.#o.relay.pull(userId, "agent", "to-agent", lastSent);
      if (items.length === 0) return;
      lastSent = items.at(-1)!.id;
      send({ type: "messages", items: items.map((item) => ({ id: item.id, body: toB64u(item.body) })) });
    }, POLL_MS);
    const deliver = () => (delivering = true);

    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        clearInterval(delivery);
        reject(new Error("the runner did not start"));
      }, 45_000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        clearInterval(delivery);
        this.#wanted.delete(userId);
        reject(new Error(`the runner exited with ${code}`));
      });
      createInterface({ input: child.stdout! }).on("line", (line) => {
        let message: { type?: string; body?: string; upTo?: number; text?: string; publicKey?: string };
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        try {
          if (message.type === "ready") {
            clearTimeout(timer);
            this.#wanted.delete(userId);
            deliver();
            resolve();
          } else if (message.type === "need-key" && typeof message.publicKey === "string") {
            // A new Bunker: its agent has made a key pair on its own disk and
            // waits for the chat key wrapped to it. Only the user's browser
            // has that key; this process passes the request and the answer.
            clearTimeout(timer);
            this.#wanted.set(userId, { publicKey: message.publicKey, give: (wrapped) => send({ type: "key", wrapped: toB64u(wrapped) }) });
            this.#log("the agent is waiting for its chat key");
            resolve();
          } else if (message.type === "reply" && message.body) {
            this.#o.relay.push(userId, "agent", "to-user", fromB64u(message.body));
          } else if (message.type === "ack" && typeof message.upTo === "number") {
            this.#o.relay.ack(userId, "agent", "to-agent", message.upTo);
          } else if (message.type === "log") {
            this.#log(`runner: ${message.text}`);
          }
        } catch (err) {
          this.#log(`relay refused the runner's message: ${(err as Error).message}`);
        }
      });
    });
    createInterface({ input: child.stderr! }).on("line", (line) => this.#log(`ssh: ${line}`));

    send({ type: "init" });
    await ready;
    this.#runners.set(userId, { site, child, timer: delivery, send });
    this.#log("runner started");
  }

  tick(userId: string): void {
    this.#runners.get(userId)?.send({ type: "tick" });
  }

  chatKeyWanted(userId: string): string | null {
    return this.#wanted.get(userId)?.publicKey ?? null;
  }

  giveChatKey(userId: string, wrapped: Uint8Array): void {
    this.#wanted.get(userId)?.give(wrapped);
  }

  /**
   * Starts the Perimeter if need be, unlocks it and forwards its settings
   * panel to a local port. This is the Tinfoil client's own `perimeter
   * open`: the owner key and storage keys stay in this process's home, and
   * the panel is the Perimeter's measured interface. It is also the
   * Perimeter's first open, which is when its storage keys are made.
   */
  async openPanel(userId: string, keys: LiveKeys): Promise<Panel> {
    const existing = this.#panels.get(userId);
    if (existing) return existing.panel;
    const site = this.#site(userId);
    if (this.#o.enclave && !(await this.#materialise(site, keys))) throw new Error("this user has no Bunker yet");
    const perimeter = await this.#status(site, "perimeter");
    if (perimeter.status !== "running") {
      await this.#startPerimeter(site);
    }
    const child = spawn("tinfoil", ["perimeter", "open", site.perimeter, "--identity", site.identity], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: site.home },
    });
    let last = "";
    const panel = await new Promise<Panel>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the Perimeter panel did not open in time")), 150_000);
      const read = (line: string) => {
        if (line.trim()) last = line.trim();
        const match = /http:\/\/127\.0\.0\.1:(\d+)\/app\/#session=([\w-]+)/.exec(line);
        if (!match) return;
        clearTimeout(timer);
        resolve({ port: Number(match[1]), session: match[2]! });
      };
      createInterface({ input: child.stdout! }).on("line", read);
      createInterface({ input: child.stderr! }).on("line", read);
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`perimeter open exited with ${code}: ${last.slice(0, 200)}`));
      });
    }).catch((err) => {
      child.kill();
      throw err;
    });
    child.removeAllListeners("exit");
    child.once("exit", () => {
      if (this.#panels.get(userId)?.child === child) this.#panels.delete(userId);
    });
    this.#panels.set(userId, { site, child, panel });
    await this.#saveVault(site);
    this.#log("Perimeter panel open");
    return panel;
  }

  /** Closes the panel, and stops the Perimeter unless the Bunker is awake. */
  async closePanel(userId: string): Promise<void> {
    const open = this.#panels.get(userId);
    if (!open) return;
    this.#panels.delete(userId);
    open.child.kill();
    await this.#saveVault(open.site);
    if (this.#runners.has(userId) || !this.#open.has(userId)) return;
    this.#log("panel closed; stopping the Perimeter");
    try {
      await this.#tinfoil(open.site, ["perimeter", "stop", open.site.perimeter]);
    } finally {
      this.#forget(open.site);
    }
  }

  /**
   * For startup, in adopt mode. A keykeeper that has just started has nobody
   * awake, so a running Perimeter was left behind by a process that died
   * before its stop timer fired. Stop it rather than let it bill
   * indefinitely. Enclave mode cannot do this: without a user's keys it
   * cannot act on their Perimeter at all.
   */
  async stopLeftovers(): Promise<void> {
    if (this.#o.enclave) return;
    const site = this.#site("");
    const perimeter = await this.#status(site, "perimeter");
    if (perimeter.status !== "running") return;
    this.#log("found the Perimeter running with nobody awake; stopping it");
    await this.stopAll();
  }

  /** For shutdown: leave nothing running, whatever state we think it is in. */
  async stopAll(): Promise<void> {
    const sites = this.#o.enclave ? [...this.#open.values()] : [this.#site("")];
    for (const runner of this.#runners.values()) {
      clearInterval(runner.timer);
      runner.child.kill();
    }
    this.#runners.clear();
    for (const open of this.#panels.values()) open.child.kill();
    this.#panels.clear();
    for (const site of sites) {
      await this.#flush(site);
      await this.#tinfoil(site, ["perimeter", "stop", site.perimeter]).catch((err) => this.#log(`could not stop ${site.perimeter}: ${err.message}`));
      this.#forget(site);
    }
  }

  /**
   * Stopping a Bunker does not flush its disk cache: in milestone 0, files
   * written shortly before a stop came back empty. Flush first.
   */
  async #flush(site: Site): Promise<void> {
    if (!existsSync(site.sshConfig)) return;
    await this.#ssh(site, "sync", 30_000).catch((err) => this.#log(`could not flush the workspace: ${err.message}`));
  }

  async stop(userId: string): Promise<void> {
    const site = this.#site(userId);
    const runner = this.#runners.get(userId);
    if (runner) {
      clearInterval(runner.timer);
      runner.child.kill();
      this.#runners.delete(userId);
    }
    this.#wanted.delete(userId);
    if (this.#o.enclave && !this.#open.has(userId)) return;
    await this.#flush(site);
    if (this.#panels.has(userId)) {
      // The user is in the Perimeter's settings: leave it running for them.
      this.#log("stopping the Bunker");
      await this.#tinfoil(site, ["bunker", "stop", site.bunker]).catch((err) => this.#log(`could not stop ${site.bunker}: ${err.message}`));
      rmSync(site.sshConfig, { force: true });
      return;
    }
    // In enclave mode the Perimeter always stops too: once the user's home
    // is forgotten there is no way to stop it later.
    const both = this.#o.stopPerimeter || Boolean(this.#o.enclave);
    this.#log(both ? "stopping the Perimeter and Bunker" : "stopping the Bunker");
    try {
      await (both ? this.#tinfoil(site, ["perimeter", "stop", site.perimeter]) : this.#tinfoil(site, ["bunker", "stop", site.bunker]));
    } finally {
      this.#forget(site);
    }
  }
}
