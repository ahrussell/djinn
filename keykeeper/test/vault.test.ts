import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { opensshKeyFiles } from "../src/sshkey.ts";
import { openVault, packDir, sealVault, unpackDir } from "../src/vault.ts";

test("an owner seed becomes a key file ssh-keygen accepts, the same every time", () => {
  const seed = new Uint8Array(32).fill(7);
  const files = opensshKeyFiles(seed, "djinn-owner");
  assert.deepEqual(opensshKeyFiles(seed, "djinn-owner"), files);
  const dir = mkdtempSync(join(tmpdir(), "djinn-key-"));
  writeFileSync(join(dir, "id"), files.privateKey, { mode: 0o600 });
  const derived = execFileSync("ssh-keygen", ["-y", "-f", join(dir, "id")], { encoding: "utf8" });
  assert.equal(derived.split(" ")[1], files.publicKey.split(" ")[1]);
  assert.notEqual(opensshKeyFiles(new Uint8Array(32).fill(8), "djinn-owner").publicKey, files.publicKey);
});

test("a vault round-trips a directory and opens only for its user and key", async () => {
  const from = mkdtempSync(join(tmpdir(), "djinn-vault-"));
  mkdirSync(join(from, ".tinfoil/resources/acct"), { recursive: true });
  writeFileSync(join(from, ".tinfoil/resources/acct/umk-1.json"), '{"key":"k"}');
  writeFileSync(join(from, ".tinfoil/trust.json"), "{}");
  writeFileSync(join(from, ".tinfoil/credentials"), "never packed");
  const key = crypto.getRandomValues(new Uint8Array(32));

  const sealed = await sealVault(key, "alice", packDir(from, [".tinfoil/resources", ".tinfoil/trust.json", ".missing"]));
  assert.ok(!Buffer.from(sealed).includes("umk-1"));

  const to = mkdtempSync(join(tmpdir(), "djinn-vault-"));
  unpackDir(to, await openVault(key, "alice", sealed));
  assert.equal(readFileSync(join(to, ".tinfoil/resources/acct/umk-1.json"), "utf8"), '{"key":"k"}');
  assert.equal(readFileSync(join(to, ".tinfoil/trust.json"), "utf8"), "{}");
  assert.throws(() => readFileSync(join(to, ".tinfoil/credentials")));

  await assert.rejects(openVault(key, "bob", sealed));
  await assert.rejects(openVault(crypto.getRandomValues(new Uint8Array(32)), "alice", sealed));
  assert.throws(() => unpackDir(to, new TextEncoder().encode('{"v":1,"files":{"../x":"AA"}}')), /outside/);
});
