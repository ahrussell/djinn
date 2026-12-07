import assert from "node:assert/strict";
import { test } from "node:test";
import { bareKey, bunkerConfig, canonical, digestOf, perimeterConfig, verifiedDigest } from "../src/release.ts";

// A real Bunker and Perimeter, created on 2026-12-06 under a throwaway owner
// key: the digests are the ones Tinfoil's control plane reported for them.
const OWNER = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIqtBk+OwjTWkFijSi2kcbNVCiorgij+sItwMSs4J3T/ djinn-probe";
const INSTANCE = "0129152f-3716-41aa-8b29-9e3ea6bed568";
const BUNKER_DIGEST = "ee859dd5e3215f1537e48781f5d7b037e586901c0d6032170f3d5900e7a40ce8";
const PERIMETER_DIGEST = "9dde3bbb5d97bddd35a2dbc99c01f4a04501e4c44e204eba72fafe9bcbccf350";

test("the published configs and an owner key give the digests Tinfoil measured", () => {
  assert.equal(digestOf(bunkerConfig("v0.1.51", OWNER, INSTANCE, 2)), BUNKER_DIGEST);
  assert.equal(digestOf(perimeterConfig("v0.1.73", OWNER)), PERIMETER_DIGEST);
  assert.equal(bareKey(OWNER), OWNER.replace(" djinn-probe", ""));
  assert.equal(canonical({ b: [1, { d: null, c: "x" }], a: true }), '{"a":true,"b":[1,{"c":"x","d":null}]}');
});

test("a reported config is accepted only if it is the published one under this user's key", () => {
  const expect = { kind: "bunker" as const, tag: "v0.1.51", ownerPublicKey: OWNER, workspaceGb: 2 };
  const honest = bunkerConfig("v0.1.51", OWNER, INSTANCE, 2);
  assert.equal(verifiedDigest(expect, { config: canonical(honest), digest: BUNKER_DIGEST }), BUNKER_DIGEST);

  const tampered = (change: (config: any) => void) => {
    const config = structuredClone(honest) as any;
    change(config);
    return { config: canonical(config), digest: digestOf(config) };
  };
  const other = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  // Another image, another owner, an extra container, a wider disk: each has a consistent digest of its own, and none is accepted.
  for (const report of [
    tampered((c) => (c.containers[0].image = "ghcr.io/someone/else@sha256:00")),
    tampered((c) => (c.containers[0].env[0].SANDBOX_OWNER_PUBLIC_KEY = other)),
    tampered((c) => c.containers.push({ name: "extra", image: "x" })),
    tampered((c) => (c.volumes[0].size = "64GB")),
    tampered((c) => (c.containers[0].env[1].SANDBOX_INSTANCE_ID = "not-an-id")),
  ]) {
    assert.throws(() => verifiedDigest(expect, report));
  }
  // The honest config for someone else's key is not this user's.
  assert.throws(() => verifiedDigest({ ...expect, ownerPublicKey: other }, { config: canonical(honest), digest: BUNKER_DIGEST }), /not built from the published/);
  // A release this keykeeper has no published config for.
  assert.throws(() => verifiedDigest({ ...expect, tag: "v9.9.9" }, { config: canonical(honest), digest: BUNKER_DIGEST }), /no published Bunker config/);
  assert.equal(
    verifiedDigest({ kind: "perimeter", tag: "v0.1.73", ownerPublicKey: OWNER }, { config: canonical(perimeterConfig("v0.1.73", OWNER)), digest: PERIMETER_DIGEST }),
    PERIMETER_DIGEST,
  );
});

test("the state volume is unlocked, or initialized only when unlocking fails", async () => {
  const { mkdtempSync, chmodSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openVolume } = await import("../src/volume.ts");
  const dir = mkdtempSync(join(tmpdir(), "djinn-volume-"));
  const asked: string[] = [];
  const answers = (table: Record<string, string>) => (operation: "u" | "i") => (asked.push(operation), table[operation]!);

  assert.equal(openVolume(dir, answers({ u: "ok", i: "failed" })), "unlocked");
  assert.deepEqual(asked.splice(0), ["u"]);
  assert.equal(openVolume(dir, answers({ u: "rejected", i: "ok" })), "initialized");
  assert.deepEqual(asked.splice(0), ["u", "i"]);
  // A wrong key on a disk that already holds data: neither works, and it stops.
  assert.throws(() => openVolume(dir, answers({ u: "rejected", i: "rejected" })), /would not open/);
  // "ok" is not believed if the directory still cannot be written.
  chmodSync(dir, 0o500);
  assert.throws(() => openVolume(dir, answers({ u: "ok", i: "ok" })), /would not open/);
  chmodSync(dir, 0o700);
});
