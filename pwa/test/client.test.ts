import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { armChallenge } from "../../shared/arm.ts";
import { fromB64u } from "../../shared/b64.ts";
import { newWrapKey, unwrap, wrapFor } from "../../shared/wrap.ts";
import { delegationChallenge, type Delegation } from "../../shared/delegation.ts";
import { DevAgent, DevBunker } from "../../keykeeper/src/devagent.ts";
import { armChallenge as serverArmChallenge, KeyRelease, systemClock } from "../../keykeeper/src/keyrelease.ts";
import { KeyStore } from "../../keykeeper/src/keystore.ts";
import { Relay } from "../../keykeeper/src/relay.ts";
import { createKeykeeperServer } from "../../keykeeper/src/server.ts";
import { Db, MemoryStore } from "../../keykeeper/src/store.ts";
import { verifyAssertion } from "../../keykeeper/src/webauthn.ts";
import { ApiError, Keykeeper } from "../src/api.ts";
import { ChatStore } from "../src/chatstore.ts";
import { changes } from "../src/upgrade.ts";
import { DevAuthenticator, type KeyValue } from "../src/devpasskey.ts";
import { deriveOwnerKeys, deriveSessionKeys, relayTokenHash } from "../src/keys.ts";
import { generatePhrase, isValidPhrase, unwrapRecovery, WORDS, wrapRecovery } from "../src/phrase.ts";

const ORIGIN = "http://localhost:5173";
const RELEASE = "fake/sandbox@v0@sha256:abc";

class MemoryStorage implements KeyValue {
  #items = new Map<string, string>();
  getItem(key: string) {
    return this.#items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.#items.set(key, value);
  }
  removeItem(key: string) {
    this.#items.delete(key);
  }
}

// A keykeeper wired the way main.ts wires it, on a free port.
const db = new Db(new MemoryStore());
let wake: (userId: string) => void = () => {};
const relay = new Relay(db, (userId) => wake(userId));
const bunker = new DevBunker(RELEASE, 0, new DevAgent(relay, mkdtempSync(join(tmpdir(), "djinn-"))));
// Timers that do not keep the test process alive after the last test.
const clock = { ...systemClock, setTimer: (fn: () => void, ms: number) => setTimeout(fn, ms).unref() };
const keyRelease = new KeyRelease(db, new KeyStore(), bunker, clock, { origin: ORIGIN, rpId: "localhost", enrolToken: null });
wake = (userId) => void keyRelease.wake(userId);
const server = createKeykeeperServer(keyRelease, relay, { corsOrigin: ORIGIN, bunkerMode: "fake" });
let api: Keykeeper;
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api = new Keykeeper(base);
  api.use((url, init) => fetch(url, init));
});
after(async () => {
  for (const userId of Object.keys(db.state.users)) await bunker.stop(userId);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test("a recovery phrase is twelve list words with a checksum", async () => {
  const words = await generatePhrase();
  assert.equal(words.length, 12);
  assert.ok(words.every((w) => WORDS.includes(w)));
  assert.ok(await isValidPhrase(words));
  assert.ok(await isValidPhrase(words.map((w) => ` ${w.toUpperCase()} `)), "case and spaces are forgiven");

  // A wrong word fails the checksum. (Fixed words: a random change would
  // slip past a 4-bit checksum one time in sixteen.)
  assert.equal(await isValidPhrase(Array(12).fill("abandon")), false);
  assert.equal(await isValidPhrase(words.slice(0, 11)), false);
  assert.equal(await isValidPhrase([...words.slice(0, 11), "notaword"]), false);
  // The standard test vector for all-zero entropy.
  assert.ok(await isValidPhrase("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about".split(" ")));
});

test("the recovery blob opens only with the right phrase", async () => {
  const words = await generatePhrase();
  const payload = {
    userId: "u1",
    ownerKey: crypto.getRandomValues(new Uint8Array(32)),
    workspaceKey: crypto.getRandomValues(new Uint8Array(32)),
    chatKey: crypto.getRandomValues(new Uint8Array(32)),
  };
  const blob = await wrapRecovery(words, payload);
  assert.deepEqual(await unwrapRecovery(words, blob), payload);
  await assert.rejects(unwrapRecovery(await generatePhrase(), blob));
});

test("the development passkey passes the keykeeper's WebAuthn check", async () => {
  const auth = new DevAuthenticator(new MemoryStorage(), ORIGIN, "localhost");
  const created = await auth.create();
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  for (let i = 0; i < 20; i++) {
    const { assertion } = await auth.get({ challenge });
    verifyAssertion(assertion, { spki: created.spki, challenge, origin: ORIGIN, rpId: "localhost" });
  }
  const again = await auth.get({ owner: true });
  assert.deepEqual(again.prf.session, created.prf.session, "PRF output is stable");
  assert.deepEqual(again.prf.owner, created.prf.owner);
  assert.notDeepEqual(again.prf.session, again.prf.owner);
});

test("the browser's arm challenge matches the keykeeper's", async () => {
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const keys = { ownerKey: new Uint8Array(32).fill(1), workspaceKey: new Uint8Array(32).fill(2) };
  assert.deepEqual(Buffer.from(await armChallenge(nonce, keys)), Buffer.from(serverArmChallenge(nonce, keys)));
});

test("onboarding and a first conversation, as the PWA performs them", async () => {
  const storage = new MemoryStorage();
  const auth = new DevAuthenticator(storage, ORIGIN, "localhost");
  assert.deepEqual(await api.config(), { bunker: "fake", attested: false, software: null, storage: null, pushKey: null, tickMinutes: 0 });

  // Create the passkey, derive every key from it, enrol.
  const created = await auth.create();
  const session = await deriveSessionKeys(created.prf.session!);
  const owner = await deriveOwnerKeys(created.prf.owner!);
  const keys = { ...owner };
  const { userId } = await api.enrol({
    credentialId: created.credentialId,
    spki: created.spki,
    keys,
    pwaTokenHash: await relayTokenHash(session.relayToken),
  });
  assert.deepEqual(await api.lookup(created.credentialId), { userId });

  // Provisioning needs the PWA's token and reports the release to sign.
  await assert.rejects(api.provision(userId, "wrong"), (err: ApiError) => err.status === 401);
  const { bunkerRelease } = await api.provision(userId, session.relayToken);
  assert.equal(bunkerRelease, RELEASE);

  const delegation: Delegation = {
    bunker_release: bunkerRelease,
    max_awake_minutes_per_day: 180,
    max_awake_minutes_per_wake: 10,
    not_after: new Date(Date.now() + 14 * 86_400_000).toISOString(),
  };
  const approved = await auth.get({ challenge: await delegationChallenge(delegation), credentialId: created.credentialId });
  await api.delegate(userId, delegation, approved.credentialId, approved.assertion);

  // The recovery blob is stored as opaque text.
  const words = await generatePhrase();
  await api.putRecoveryBlob(userId, session.relayToken, "phrase", await wrapRecovery(words, { userId, ...keys, chatKey: session.chatKey }));
  await assert.rejects(api.putRecoveryBlob(userId, "wrong", "phrase", "x"), (err: ApiError) => err.status === 401);
  assert.ok(db.state.users[userId]!.recoveryBlobs.phrase);

  // First conversation: the hello wakes the Bunker and the stand-in replies.
  const chat = new ChatStore(api, storage, { userId, ...session });
  await chat.load();
  await chat.send("hello", "");
  let status = await api.status(userId);
  assert.equal(status.armed, true);
  // The Bunker has no chat key yet: it asks for one, and the PWA wraps it to
  // the Bunker's public key. The keykeeper only carries the wrapped bytes.
  const deadline = Date.now() + 5000;
  let given = "";
  while (chat.entries.filter((e) => e.from === "agent").length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const wanted = (await api.status(userId)).chatKeyWanted;
    if (wanted && wanted !== given) {
      await assert.rejects(api.giveChatKey(userId, "wrong", new Uint8Array(100)), (err: ApiError) => err.status === 401);
      await api.giveChatKey(userId, session.relayToken, await wrapFor(fromB64u(wanted), session.chatKey));
      given = wanted;
    }
    await chat.receive();
  }
  assert.equal(chat.entries.filter((e) => e.from === "agent").length, 2);
  assert.ok(given, "the Bunker asked for the chat key");
  assert.equal((await api.status(userId)).chatKeyWanted, null);
  status = await api.status(userId);
  assert.equal(status.awake, true);
  assert.equal(await chat.receive(), 0, "acknowledged messages are not delivered twice");

  // A later sign-in on the same device re-derives the keys and reads the log.
  const signedIn = await auth.get({});
  const later = new ChatStore(api, storage, { userId, ...(await deriveSessionKeys(signedIn.prf.session!)) });
  await later.load();
  assert.equal(later.entries.length, 3);
  assert.ok(!storage.getItem(`djinn.chat.${userId}`)!.includes("stand-in"), "the saved log is ciphertext");

  // Re-arm after the keykeeper has lost its keys.
  const nonce = await api.challenge(userId);
  const rearm = await auth.get({ challenge: await armChallenge(nonce, keys), credentialId: created.credentialId });
  assert.deepEqual(await api.arm(userId, keys, rearm.credentialId, rearm.assertion), { armed: true });
});

test("browsers on the PWA's origin may call the keykeeper", async () => {
  const preflight = await fetch(`${base}/enrol`, { method: "OPTIONS", headers: { origin: ORIGIN } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), ORIGIN);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /authorization/);
});

test("a secret wrapped to a public key opens only with its private half", async () => {
  const pair = await newWrapKey();
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const wrapped = await wrapFor(pair.publicKey, secret);
  assert.deepEqual(Buffer.from(await unwrap(pair, wrapped)), Buffer.from(secret));
  assert.ok(!Buffer.from(wrapped).includes(Buffer.from(secret)));
  await assert.rejects(unwrap(await newWrapKey(), wrapped));
  const bent = wrapped.slice();
  bent[bent.length - 1]! ^= 1;
  await assert.rejects(unwrap(pair, bent));
});

test("a changed release is noticed, with links to read the change", () => {
  const now = { keykeeper: "ahrussell/djinn@v0.1.8", bunker: "tinfoilsh/confidential-agent-sandbox@v0.1.51", perimeter: "tinfoilsh/confidential-agent-monitor@v0.1.73" };
  assert.deepEqual(changes(now, now), []);
  assert.deepEqual(changes({ ...now, keykeeper: "ahrussell/djinn@v0.1.7" }, now), [
    {
      part: "keykeeper",
      repo: "ahrussell/djinn",
      from: "v0.1.7",
      to: "v0.1.8",
      release: "https://github.com/ahrussell/djinn/releases/tag/v0.1.8",
      compare: "https://github.com/ahrussell/djinn/compare/v0.1.7...v0.1.8",
    },
  ]);
  // Nothing recorded yet: every part is new to this device, with no comparison to offer.
  const first = changes(undefined, now);
  assert.deepEqual(first.map((c) => [c.part, c.from, c.compare]), [["keykeeper", "", ""], ["bunker", "", ""], ["perimeter", "", ""]]);
  // A part the keykeeper does not name is not reported as changed; a moved repository gets no comparison.
  assert.deepEqual(changes(now, { ...now, bunker: "" }), []);
  assert.equal(changes({ ...now, bunker: "someone/else@v0.1.50" }, now)[0]!.compare, "");
  assert.equal(changes(now, { ...now, keykeeper: "local/djinn@a b" })[0]!.release, "");
});
