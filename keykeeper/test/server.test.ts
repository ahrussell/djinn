import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { fromB64u, toB64u, utf8 } from "../../shared/b64.ts";
import { delegationChallenge } from "../../shared/delegation.ts";
import { open, seal } from "../../shared/seal.ts";
import { hashToken } from "../src/relay.ts";
import { createKeykeeperServer } from "../src/server.ts";
import type { Assertion } from "../src/webauthn.ts";
import { boot, makeDelegation, makeKeys, makePasskey, PWA_TOKEN, settle, signAssertion } from "./helpers.ts";

const kk = boot();
const server = createKeykeeperServer(kk.keyRelease, kk.relay);
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

function wire(a: Assertion) {
  return {
    authenticatorData: toB64u(a.authenticatorData),
    clientDataJSON: toB64u(a.clientDataJSON),
    signature: toB64u(a.signature),
  };
}

async function post(path: string, body: unknown, token?: string) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

test("enrol, delegate, chat round trip over HTTP", async () => {
  const passkey = makePasskey();
  const keys = makeKeys();
  // The chat key is the browser's and the agent's; the keykeeper is never sent it.
  const chatKey = crypto.getRandomValues(new Uint8Array(32));

  const enrolled = await post("/enrol", {
    credentialId: passkey.credentialId,
    spki: toB64u(passkey.spki),
    ownerKey: toB64u(keys.ownerKey),
    workspaceKey: toB64u(keys.workspaceKey),
    pwaTokenHash: hashToken(PWA_TOKEN),
  });
  assert.equal(enrolled.status, 201);
  const { userId, agentRelayToken } = enrolled.json;

  const delegation = makeDelegation();
  const delegated = await post("/delegate", {
    userId,
    delegation,
    credentialId: passkey.credentialId,
    assertion: wire(signAssertion(passkey, await delegationChallenge(delegation))),
  });
  assert.equal(delegated.status, 200);

  // The PWA sends a sealed message. That alone wakes the Bunker.
  const sealed = await seal(chatKey, "to-agent", 1, utf8("what's new?"));
  const pushed = await fetch(`${base}/relay/${userId}/to-agent`, {
    method: "POST",
    headers: { authorization: `Bearer ${PWA_TOKEN}` },
    body: sealed,
  });
  assert.equal(pushed.status, 201);
  await settle();
  assert.ok(kk.bunker.unlocked.has(userId), "Bunker was woken and unlocked");

  // The agent pulls it, opens it, replies, and acknowledges.
  const inbox = await fetch(`${base}/relay/${userId}/to-agent?after=0`, {
    headers: { authorization: `Bearer ${agentRelayToken}` },
  }).then((r) => r.json() as Promise<{ items: { id: number; body: string }[] }>);
  assert.equal(inbox.items.length, 1);
  const opened = await open(chatKey, "to-agent", 1, fromB64u(inbox.items[0]!.body));
  assert.deepEqual(opened, utf8("what's new?"));

  const reply = await seal(chatKey, "to-user", 1, utf8("nothing worth your time"));
  await fetch(`${base}/relay/${userId}/to-user`, {
    method: "POST",
    headers: { authorization: `Bearer ${agentRelayToken}` },
    body: reply,
  });
  const acked = await post(`/relay/${userId}/to-agent/ack`, { upTo: inbox.items[0]!.id }, agentRelayToken);
  assert.equal(acked.status, 200);

  const outbox = await fetch(`${base}/relay/${userId}/to-user`, {
    headers: { authorization: `Bearer ${PWA_TOKEN}` },
  }).then((r) => r.json() as Promise<{ items: { id: number; body: string }[] }>);
  assert.deepEqual(
    await open(chatKey, "to-user", 1, fromB64u(outbox.items[0]!.body)),
    utf8("nothing worth your time"),
  );

  // The relay only ever stored ciphertext.
  const stored = JSON.stringify(kk.store.load());
  assert.ok(!stored.includes(toB64u(utf8("what's new?"))));

  const status = await fetch(`${base}/status/${userId}`).then((r) => r.json() as Promise<Record<string, unknown>>);
  assert.equal(status.armed, true);
  assert.equal(status.awake, true);
});

test("the relay needs a valid token and respects sides", async () => {
  const passkey = makePasskey("cred-http-2");
  const keys = makeKeys();
  const { json } = await post("/enrol", {
    credentialId: passkey.credentialId,
    spki: toB64u(passkey.spki),
    ownerKey: toB64u(keys.ownerKey),
    workspaceKey: toB64u(keys.workspaceKey),
    pwaTokenHash: hashToken("other-pwa-token"),
  });
  const { userId, agentRelayToken } = json;

  assert.equal((await fetch(`${base}/relay/${userId}/to-agent`)).status, 401);
  assert.equal((await fetch(`${base}/relay/${userId}/to-agent`, { headers: { authorization: "Bearer nope" } })).status, 401);
  // Another user's token does not work here.
  assert.equal((await fetch(`${base}/relay/${userId}/to-user`, { headers: { authorization: `Bearer ${PWA_TOKEN}` } })).status, 401);
  // The agent cannot write to its own inbox.
  const wrongSide = await fetch(`${base}/relay/${userId}/to-agent`, {
    method: "POST",
    headers: { authorization: `Bearer ${agentRelayToken}` },
    body: "x",
  });
  assert.equal(wrongSide.status, 403);
  assert.equal((await fetch(`${base}/relay/${userId}/sideways`, { headers: { authorization: `Bearer ${agentRelayToken}` } })).status, 404);
});

test("bad requests get clear errors, not crashes", async () => {
  assert.equal((await post("/enrol", { credentialId: "c" })).status, 400);
  assert.equal((await post("/challenge", { userId: "nobody" })).status, 404);
  assert.equal((await post("/nope", {})).status, 404);
  assert.equal((await post("/wake/nobody", {})).json.result, "unknown-user");
  const notJson = await fetch(`${base}/delegate`, { method: "POST", body: "not json" });
  assert.equal(notJson.status, 400);
  assert.equal((await fetch(`${base}/enrol`)).status, 405);
});
