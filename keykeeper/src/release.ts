// Which software a user's keys may be given to, worked out here rather than
// taken on anyone's word.
//
// A Bunker's measured config is Tinfoil's published config for its release
// (templates.ts) with three things filled in: the owner's public key, an
// instance id, and the size of the workspace disk. Its digest, the one the
// attestation is checked against, is the SHA-256 of that config as canonical
// JSON. So given what the control plane says a Bunker was built from, this
// module rebuilds the config from the published template and this user's own
// key, and accepts the digest only if the two agree exactly. A config with a
// different image, another owner's key, an extra container or a changed
// network rule does not hash to a digest this module will name.
//
// The instance id is the one part taken from the report. It is checked to be
// an id and nothing else; it names the resource and grants nothing.

import { createHash } from "node:crypto";
import { BUNKER_TEMPLATES, PERIMETER_TEMPLATES } from "./templates.ts";

export const BUNKER_REPO = "tinfoilsh/confidential-agent-sandbox";
export const PERIMETER_REPO = "tinfoilsh/confidential-agent-monitor";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** JSON with keys sorted and no spacing: the form the config digest is taken over. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, each]) => `${JSON.stringify(key)}:${canonical(each)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const digestOf = (config: unknown) => createHash("sha256").update(canonical(config)).digest("hex");

/** The key itself, without the comment an OpenSSH public key file may carry. */
export function bareKey(publicKey: string): string {
  const [type, body] = publicKey.trim().split(/\s+/);
  if (type !== "ssh-ed25519" || !body) throw new Error("not an Ed25519 public key");
  return `${type} ${body}`;
}

type Container = { env: (string | Record<string, string>)[] };

function setEnv(config: Json, name: string, value: string): void {
  const container = (config as { containers: Container[] }).containers[0]!;
  const entry = container.env.find((each) => typeof each === "object" && name in each) as Record<string, string> | undefined;
  if (!entry) throw new Error(`the published config has no ${name}`);
  entry[name] = value;
}

function getEnv(config: unknown, name: string): string {
  const containers = (config as { containers?: Container[] } | null)?.containers;
  const entry = containers?.[0]?.env?.find((each) => typeof each === "object" && each !== null && name in each) as Record<string, string> | undefined;
  return typeof entry?.[name] === "string" ? entry[name] : "";
}

const INSTANCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The config a Bunker of this release, owner and size must have. */
export function bunkerConfig(tag: string, ownerPublicKey: string, instanceId: string, workspaceGb: number): Json {
  const template = BUNKER_TEMPLATES[tag];
  if (!template) throw new Error(`no published Bunker config for ${tag} is built into this keykeeper`);
  if (!INSTANCE_ID.test(instanceId)) throw new Error("the Bunker's instance id is not an id");
  const config = structuredClone(template) as Json;
  setEnv(config, "SANDBOX_OWNER_PUBLIC_KEY", bareKey(ownerPublicKey));
  setEnv(config, "SANDBOX_INSTANCE_ID", instanceId);
  (config as { volumes: { size: string }[] }).volumes[0]!.size = `${workspaceGb}GB`;
  return config;
}

/** The config a Perimeter of this release and owner must have. */
export function perimeterConfig(tag: string, ownerPublicKey: string): Json {
  const template = PERIMETER_TEMPLATES[tag];
  if (!template) throw new Error(`no published Perimeter config for ${tag} is built into this keykeeper`);
  const config = structuredClone(template) as Json;
  setEnv(config, "MONITOR_OWNER_PUBLIC_KEY", bareKey(ownerPublicKey));
  return config;
}

export interface Expectation {
  kind: "bunker" | "perimeter";
  tag: string;
  /** This user's owner key, as derived from their passkey. */
  ownerPublicKey: string;
  /** Bunkers only. */
  workspaceGb?: number;
}

/**
 * Checks what the control plane reports against the published config, and
 * returns the digest of the config this keykeeper built itself. Throws unless
 * that is the digest reported.
 */
export function verifiedDigest(expect: Expectation, reported: { config: string; digest: string }): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reported.config);
  } catch {
    throw new Error(`the ${expect.kind}'s reported config is not JSON`);
  }
  const ours =
    expect.kind === "bunker"
      ? bunkerConfig(expect.tag, expect.ownerPublicKey, getEnv(parsed, "SANDBOX_INSTANCE_ID"), expect.workspaceGb ?? 0)
      : perimeterConfig(expect.tag, expect.ownerPublicKey);
  const digest = digestOf(ours);
  if (digest !== reported.digest) {
    throw new Error(`the ${expect.kind} was not built from the published ${expect.tag} config under this user's key`);
  }
  return digest;
}
