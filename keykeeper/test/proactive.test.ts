// Scheduled check-ins and notifications: what lets a Djinni write first.

import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { test } from "node:test";
import { CHECK_IN, MAX_UNASKED_PER_DAY, unasked } from "../../agent/runner.ts";
import { fromB64u, utf8 } from "../../shared/b64.ts";
import { delegationChallenge } from "../../shared/delegation.ts";
import { checkEndpoint, newVapidKey, Push, PushError, vapidHeader, type Post } from "../src/push.ts";
import { Relay } from "../src/relay.ts";
import { Scheduler } from "../src/scheduler.ts";
import { boot, enrol, makeDelegation, PWA_TOKEN, signAssertion } from "./helpers.ts";

const MINUTE = 60_000;
const FCM = "https://fcm.googleapis.com/fcm/send/abc123";

async function enrolled(kk = boot()) {
  const user = enrol(kk);
  const d = makeDelegation({ not_after: "2026-12-20T12:00:00Z" });
  await kk.keyRelease.delegate(user.userId, d, user.passkey.credentialId, signAssertion(user.passkey, await delegationChallenge(d)));
  return { kk, ...user };
}

test("a check-in wakes the agent and tells it nobody wrote", async () => {
  const { kk, userId } = await enrolled();
  assert.equal(await kk.keyRelease.tick(userId), "started");
  assert.deepEqual(kk.bunker.calls.slice(-2), [`unlock:${userId}`, `tick:${userId}`]);
});

test("an agent already awake is left to its conversation", async () => {
  const { kk, userId } = await enrolled();
  assert.equal(await kk.keyRelease.wake(userId), "started");
  assert.equal(await kk.keyRelease.tick(userId), "already-awake");
  assert.ok(!kk.bunker.calls.includes(`tick:${userId}`));
});

test("a check-in is a wake like any other: no delegation, no wake", async () => {
  const kk = boot();
  const { userId } = enrol(kk);
  assert.equal(await kk.keyRelease.tick(userId), "no-delegation");
  assert.deepEqual(kk.bunker.calls, []);
});

test("the scheduler checks in once an interval, and not on first sight", async () => {
  const { kk, userId } = await enrolled();
  const ticks: string[] = [];
  const scheduler = new Scheduler(kk.db, (id) => ticks.push(id), kk.clock, 120);
  scheduler.start();
  assert.deepEqual(ticks, [], "nothing at start-up");
  for (let i = 0; i < 120; i++) await kk.clock.advance(MINUTE);
  assert.deepEqual(ticks, [userId], "once within the first interval");
  for (let i = 0; i < 240; i++) await kk.clock.advance(MINUTE);
  assert.equal(ticks.length, 3);
  scheduler.stop();
  for (let i = 0; i < 240; i++) await kk.clock.advance(MINUTE);
  assert.equal(ticks.length, 3, "stopped");
});

test("the scheduler leaves out users who have signed no delegation, and does nothing at 0", async () => {
  const kk = boot();
  enrol(kk);
  const ticks: string[] = [];
  new Scheduler(kk.db, (id) => ticks.push(id), kk.clock, 60).start();
  for (let i = 0; i < 130; i++) await kk.clock.advance(MINUTE);
  assert.equal(ticks.length, 0);

  const signed = await enrolled();
  const off: string[] = [];
  new Scheduler(signed.kk.db, (id) => off.push(id), signed.kk.clock, 0).start();
  for (let i = 0; i < 130; i++) await signed.kk.clock.advance(MINUTE);
  assert.equal(off.length, 0);
});

test("a check-in's answer is sent only if it says something", () => {
  assert.equal(unasked("NOTHING"), null);
  assert.equal(unasked("  nothing.\n"), null);
  assert.equal(unasked(""), null);
  assert.equal(unasked("Your build on main has been failing since 9."), "Your build on main has been failing since 9.");
  assert.equal(unasked("Nothing urgent, but your flight moved to 7am."), "Nothing urgent, but your flight moved to 7am.");
  assert.match(CHECK_IN, /NOTHING/);
  assert.ok(MAX_UNASKED_PER_DAY >= 1);
});

test("only the browsers' push services are accepted as endpoints", () => {
  assert.equal(checkEndpoint(FCM), FCM);
  checkEndpoint("https://web.push.apple.com/QGk3");
  checkEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc");
  for (const bad of ["http://fcm.googleapis.com/x", "https://example.com/x", "https://fcm.googleapis.com.evil.test/x", "https://127.0.0.1/x", "https://fcm.googleapis.com:8443/x", "not a url", 7, undefined]) {
    assert.throws(() => checkEndpoint(bad), PushError, String(bad));
  }
});

test("the push token is signed for the push service's origin and verifies under the public key", () => {
  const key = newVapidKey();
  const now = Date.parse("2026-12-07T12:00:00Z");
  const header = vapidHeader(key, FCM, "https://djinn.example", now);
  const [, token, k] = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(header)!;
  assert.equal(k, key.publicKey);
  const [head, claims, signature] = token!.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(fromB64u(head!)).toString()), { typ: "JWT", alg: "ES256" });
  assert.deepEqual(JSON.parse(Buffer.from(fromB64u(claims!)).toString()), { aud: "https://fcm.googleapis.com", exp: now / 1000 + 12 * 3600, sub: "https://djinn.example" });
  const point = fromB64u(key.publicKey);
  assert.equal(point.length, 65);
  const publicKey = createPublicKey({ key: { kty: "EC", crv: "P-256", x: key.privateJwk.x, y: key.privateJwk.y }, format: "jwk" });
  assert.ok(verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, fromB64u(signature!)));
});

test("a notification is an empty, signed request; a dropped subscription is forgotten", async () => {
  const kk = boot();
  const { userId } = enrol(kk);
  const sent: { url: string; headers: Record<string, string> }[] = [];
  let status = 201;
  const post: Post = async (url, init) => {
    sent.push({ url, headers: init.headers });
    return { status };
  };
  const push = new Push(kk.db, "https://djinn.example", post, () => kk.clock.now());

  assert.equal(await push.notify(userId), "none", "not asked for");
  assert.throws(() => push.subscribe(userId, "https://example.com/hook"), PushError);
  push.subscribe(userId, FCM);
  assert.equal(await push.notify(userId), "sent");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url, FCM);
  assert.equal(sent[0]!.headers["content-length"], "0");
  assert.match(sent[0]!.headers.authorization!, /^vapid t=/);
  assert.equal(push.publicKey(), kk.db.state.vapid!.publicKey, "one key, kept");

  status = 500;
  assert.equal(await push.notify(userId), "failed");
  assert.equal(kk.db.state.users[userId]!.pushEndpoint, FCM, "kept through a passing failure");
  status = 410;
  assert.equal(await push.notify(userId), "gone");
  assert.equal(kk.db.state.users[userId]!.pushEndpoint, null);
  push.subscribe(userId, FCM);
  push.subscribe(userId, null);
  assert.equal(await push.notify(userId), "none");
});

test("the relay asks for a notification only when the app is not collecting", () => {
  const kk = boot();
  const { userId } = enrol(kk);
  const notified: string[] = [];
  let now = 1_000_000;
  const relay = new Relay(kk.db, () => {}, undefined, (id) => notified.push(id), () => now);

  relay.push(userId, "agent", "to-user", utf8("first"));
  assert.deepEqual(notified, [userId], "nobody has collected");

  relay.pull(userId, "pwa", "to-user", 0);
  now += 2_000;
  relay.push(userId, "agent", "to-user", utf8("second"));
  assert.equal(notified.length, 1, "the app is open");

  now += 60_000;
  relay.push(userId, "agent", "to-user", utf8("third"));
  assert.equal(notified.length, 2, "the app has gone quiet");

  relay.push(userId, "pwa", "to-agent", utf8("from the user"));
  assert.equal(notified.length, 2, "the user's own messages notify nobody");
  assert.equal(relay.authenticate(userId, PWA_TOKEN), "pwa");
});
