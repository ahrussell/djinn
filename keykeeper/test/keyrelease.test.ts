import assert from "node:assert/strict";
import { test } from "node:test";
import { delegationChallenge, type Delegation } from "../../shared/delegation.ts";
import { armChallenge, KeyReleaseError } from "../src/keyrelease.ts";
import { MemoryStore } from "../src/store.ts";
import {
  boot,
  enrol,
  FakeClock,
  makeDelegation,
  makeKeys,
  makePasskey,
  signAssertion,
  type TestPasskey,
} from "./helpers.ts";

const MINUTE = 60_000;

async function delegate(kk: ReturnType<typeof boot>, userId: string, passkey: TestPasskey, d: Delegation) {
  const assertion = signAssertion(passkey, await delegationChallenge(d));
  return kk.keyRelease.delegate(userId, d, passkey.credentialId, assertion);
}

async function enrolled(kk = boot(), d = makeDelegation()) {
  const user = enrol(kk);
  await delegate(kk, user.userId, user.passkey, d);
  return { kk, ...user };
}

test("wake starts, attests, unlocks, and stops on the keykeeper's timer", async () => {
  const { kk, userId } = await enrolled();
  assert.equal(await kk.keyRelease.wake(userId), "started");
  assert.deepEqual(kk.bunker.calls, [`start:${userId}`, `attest:${userId}`, `unlock:${userId}`]);
  assert.equal(await kk.keyRelease.wake(userId), "already-awake");

  await kk.clock.advance(9 * MINUTE);
  assert.ok(kk.bunker.running.has(userId), "still running before the limit");
  await kk.clock.advance(1 * MINUTE);
  assert.ok(!kk.bunker.running.has(userId), "stopped at the limit");
  assert.equal(kk.keyRelease.status(userId).awake, false);
});

test("wake refuses without a delegation", async () => {
  const kk = boot();
  const { userId } = enrol(kk);
  assert.equal(await kk.keyRelease.wake(userId), "no-delegation");
  assert.equal(await kk.keyRelease.wake("nobody"), "unknown-user");
  assert.deepEqual(kk.bunker.calls, []);
});

test("wake refuses once the delegation has expired", async () => {
  const { kk, userId } = await enrolled(boot(), makeDelegation({ not_after: "2026-12-06T13:00:00Z" }));
  await kk.clock.advance(61 * MINUTE);
  assert.equal(await kk.keyRelease.wake(userId), "delegation-expired");
  assert.deepEqual(kk.bunker.calls, []);
});

test("the keys are dropped the moment the delegation ends", async () => {
  const { kk, userId, passkey } = await enrolled(boot(), makeDelegation({ not_after: "2026-12-06T13:00:00Z" }));
  assert.equal(kk.keyRelease.status(userId).armed, true);
  await kk.clock.advance(59 * MINUTE);
  assert.equal(kk.keyRelease.status(userId).armed, true, "held until the end");
  await kk.clock.advance(2 * MINUTE);
  assert.equal(kk.keyRelease.status(userId).armed, false, "dropped with no wake attempted");

  // Not taken back until the passkey has signed new terms.
  const keys = makeKeys();
  const arm = () => {
    const nonce = kk.keyRelease.newChallenge(userId);
    kk.keyRelease.arm(userId, keys, passkey.credentialId, signAssertion(passkey, armChallenge(nonce, keys)));
  };
  assert.throws(arm, /renew it first/);
  await delegate(kk, userId, passkey, makeDelegation({ not_after: "2026-12-08T12:00:00Z" }));
  arm();
  assert.equal(await kk.keyRelease.wake(userId), "started");
});

test("a delegation ending mid-wake stops the Bunker and drops the keys", async () => {
  const { kk, userId } = await enrolled(boot(), makeDelegation({ not_after: "2026-12-06T12:05:00Z" }));
  assert.equal(await kk.keyRelease.wake(userId), "started");
  await kk.clock.advance(6 * MINUTE);
  assert.ok(!kk.bunker.running.has(userId), "stopped before its ten minutes were up");
  assert.equal(kk.keyRelease.status(userId).awake, false);
  assert.equal(kk.keyRelease.status(userId).armed, false);
});

test("a renewed delegation moves the moment the keys are dropped", async () => {
  const { kk, userId, passkey } = await enrolled(boot(), makeDelegation({ not_after: "2026-12-06T13:00:00Z" }));
  await delegate(kk, userId, passkey, makeDelegation({ not_after: "2026-12-20T12:00:00Z" }));
  await kk.clock.advance(13 * 24 * 60 * MINUTE);
  assert.equal(kk.keyRelease.status(userId).armed, true);
  await kk.clock.advance(24 * 60 * MINUTE + MINUTE);
  assert.equal(kk.keyRelease.status(userId).armed, false);
});

test("a Bunker running a different release gets no key and is stopped", async () => {
  const { kk, userId } = await enrolled();
  kk.bunker.release = "tinfoilsh/confidential-agent-sandbox@v1@sha256:evil";
  assert.equal(await kk.keyRelease.wake(userId), "wrong-release");
  assert.ok(!kk.bunker.calls.some((c) => c.startsWith("unlock")), "never unlocked");
  assert.ok(!kk.bunker.running.has(userId));
  assert.equal(kk.keyRelease.status(userId).minutesUsedToday, 0, "not charged");
});

test("a Bunker failure is contained and not charged", async () => {
  const { kk, userId } = await enrolled();
  kk.bunker.failOn = "unlock";
  assert.equal(await kk.keyRelease.wake(userId), "bunker-error");
  assert.ok(!kk.bunker.running.has(userId));
  assert.equal(kk.keyRelease.status(userId).minutesUsedToday, 0);
  kk.bunker.failOn = null;
  assert.equal(await kk.keyRelease.wake(userId), "started");
});

test("the daily budget caps wakes and resets the next day", async () => {
  const { kk, userId } = await enrolled(); // 30 minutes a day, 10 per wake
  for (let i = 0; i < 3; i++) {
    assert.equal(await kk.keyRelease.wake(userId), "started");
    await kk.clock.advance(10 * MINUTE);
  }
  assert.equal(await kk.keyRelease.wake(userId), "budget-exhausted");
  await kk.clock.advance(24 * 60 * MINUTE);
  assert.equal(await kk.keyRelease.wake(userId), "started");
});

test("the last wake of the day is shortened to what remains", async () => {
  const { kk, userId } = await enrolled(boot(), makeDelegation({ max_awake_minutes_per_day: 15 }));
  assert.equal(await kk.keyRelease.wake(userId), "started");
  await kk.clock.advance(10 * MINUTE);
  assert.equal(await kk.keyRelease.wake(userId), "started");
  await kk.clock.advance(5 * MINUTE);
  assert.ok(!kk.bunker.running.has(userId), "stopped after the remaining five minutes");
  assert.equal(await kk.keyRelease.wake(userId), "budget-exhausted");
});

test("delegate rejects terms the passkey did not sign", async () => {
  const kk = boot();
  const { userId, passkey } = enrol(kk);
  const signed = makeDelegation();
  const assertion = signAssertion(passkey, await delegationChallenge(signed));
  const altered = { ...signed, bunker_release: "evil@sha256:0" };
  await assert.rejects(kk.keyRelease.delegate(userId, altered, passkey.credentialId, assertion), /passkey check failed/);
  assert.equal(kk.keyRelease.status(userId).delegation, null);
});

test("delegate rejects another user's passkey and malformed delegations", async () => {
  const kk = boot();
  const { userId } = enrol(kk);
  const stranger = makePasskey("cred-2");
  await assert.rejects(delegate(kk, userId, stranger, makeDelegation()), /unknown passkey/);

  const { passkey } = enrol(kk, makePasskey("cred-3"));
  const bad = { ...makeDelegation(), surprise: true } as unknown as Delegation;
  await assert.rejects(kk.keyRelease.delegate(userId, bad, passkey.credentialId, signAssertion(passkey, new Uint8Array(32))), {
    status: 400,
  });
});

test("after a reboot, state survives but the agent stays asleep until re-armed", async () => {
  const store = new MemoryStore();
  const clock = new FakeClock();
  const { userId, passkey, keys } = await enrolled(boot(store, clock));

  const rebooted = boot(store, clock);
  assert.equal(rebooted.keyRelease.status(userId).armed, false);
  assert.deepEqual(rebooted.keyRelease.status(userId).delegation, makeDelegation());
  assert.equal(await rebooted.keyRelease.wake(userId), "not-armed");

  const nonce = rebooted.keyRelease.newChallenge(userId);
  rebooted.keyRelease.arm(userId, keys, passkey.credentialId, signAssertion(passkey, armChallenge(nonce, keys)));
  assert.equal(await rebooted.keyRelease.wake(userId), "started");
});

test("arm needs a fresh challenge bound to the keys being sent", async () => {
  const { kk, userId, passkey, keys } = await enrolled();

  assert.throws(
    () => kk.keyRelease.arm(userId, keys, passkey.credentialId, signAssertion(passkey, new Uint8Array(32))),
    /no fresh challenge/,
  );

  // An assertion over one set of keys cannot be used to install another.
  let nonce = kk.keyRelease.newChallenge(userId);
  const assertion = signAssertion(passkey, armChallenge(nonce, keys));
  assert.throws(() => kk.keyRelease.arm(userId, makeKeys(), passkey.credentialId, assertion), /passkey check failed/);

  // The challenge is single use, even after a failed attempt.
  assert.throws(() => kk.keyRelease.arm(userId, keys, passkey.credentialId, assertion), /no fresh challenge/);

  // And it expires.
  nonce = kk.keyRelease.newChallenge(userId);
  await kk.clock.advance(6 * MINUTE);
  assert.throws(
    () => kk.keyRelease.arm(userId, keys, passkey.credentialId, signAssertion(passkey, armChallenge(nonce, keys))),
    /no fresh challenge/,
  );
});

test("enrol can be closed with a token, and refuses duplicates", () => {
  const kk = boot(new MemoryStore(), new FakeClock(), "invite");
  const passkey = makePasskey();
  const req = { credentialId: passkey.credentialId, spki: passkey.spki, keys: makeKeys(), pwaTokenHash: "x" };
  assert.throws(() => kk.keyRelease.enrol(req), KeyReleaseError);
  assert.throws(() => kk.keyRelease.enrol({ ...req, enrolToken: "wrong!" }), /closed/);
  kk.keyRelease.enrol({ ...req, enrolToken: "invite" });
  assert.throws(() => kk.keyRelease.enrol({ ...req, enrolToken: "invite" }), /already enrolled/);
});

test("live keys never reach the store", async () => {
  const store = new MemoryStore();
  const { keys } = await enrolled(boot(store));
  const persisted = JSON.stringify(store.load());
  for (const key of [keys.ownerKey, keys.workspaceKey]) {
    assert.ok(!persisted.includes(Buffer.from(key).toString("base64url")));
    assert.ok(!persisted.includes(Buffer.from(key).toString("base64")));
    assert.ok(!persisted.includes(Buffer.from(key).toString("hex")));
  }
});

test("status reports how the last wake ended", async () => {
  const { kk, userId } = await enrolled();
  assert.equal(kk.keyRelease.status(userId).lastWake, null);
  kk.bunker.failOn = "attest";
  assert.equal(await kk.keyRelease.wake(userId), "bunker-error");
  assert.equal(kk.keyRelease.status(userId).lastWake?.result, "bunker-error");
  assert.equal(kk.keyRelease.status(userId).lastWake?.detail, "attest failed");
  kk.bunker.failOn = null;
  assert.equal(await kk.keyRelease.wake(userId), "started");
  assert.equal(kk.keyRelease.status(userId).lastWake?.result, "started");
});

test("a Perimeter panel opens only for an armed user and closes on a timer", async () => {
  const { kk, userId } = await enrolled();
  await assert.rejects(kk.keyRelease.openPanel(userId), (err: KeyReleaseError) => err.status === 501, "no Perimeter on the stand-in");

  const opened: string[] = [];
  kk.bunker.openPanel = async (id) => (opened.push(`open:${id}`), { port: 4242, session: "panel-token" });
  kk.bunker.closePanel = async (id) => void opened.push(`close:${id}`);
  const { session } = await kk.keyRelease.openPanel(userId);
  assert.equal(kk.keyRelease.panelPort(session), 4242);
  assert.equal(kk.keyRelease.panelPort("someone-else"), null);
  assert.equal(kk.keyRelease.anyPanelPort(), 4242);

  await kk.clock.advance(19 * MINUTE);
  assert.equal(kk.keyRelease.panelPort(session), 4242, "still open before the limit");
  await kk.clock.advance(1 * MINUTE);
  assert.equal(kk.keyRelease.panelPort(session), null, "closed at the limit");
  assert.deepEqual(opened, [`open:${userId}`, `close:${userId}`]);

  const fresh = boot(kk.store, kk.clock);
  fresh.bunker.openPanel = async () => ({ port: 1, session: "x" });
  await assert.rejects(fresh.keyRelease.openPanel(userId), (err: KeyReleaseError) => err.status === 409, "not armed after a reboot");
});
