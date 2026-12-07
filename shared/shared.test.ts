import assert from "node:assert/strict";
import { test } from "node:test";
import { fromB64u, toB64u, utf8 } from "./b64.ts";
import { canonicalDelegation, delegationChallenge, parseDelegation } from "./delegation.ts";
import { open, seal } from "./seal.ts";

const delegation = {
  bunker_release: "tinfoilsh/confidential-agent-sandbox@v1@sha256:abc",
  max_awake_minutes_per_day: 180,
  max_awake_minutes_per_wake: 10,
  not_after: "2026-12-20T00:00:00Z",
};

test("base64url round-trips and rejects bad input", () => {
  const bytes = crypto.getRandomValues(new Uint8Array(33));
  assert.deepEqual(fromB64u(toB64u(bytes)), bytes);
  assert.throws(() => fromB64u("a+b/"));
});

test("delegation hashing ignores field order", async () => {
  const reordered = parseDelegation({
    not_after: delegation.not_after,
    max_awake_minutes_per_wake: 10,
    max_awake_minutes_per_day: 180,
    bunker_release: delegation.bunker_release,
  });
  assert.deepEqual(canonicalDelegation(reordered), canonicalDelegation(delegation));
  assert.deepEqual(await delegationChallenge(reordered), await delegationChallenge(delegation));
});

test("delegation hash changes with any field", async () => {
  const base = toB64u(await delegationChallenge(delegation));
  const other = toB64u(await delegationChallenge({ ...delegation, bunker_release: "evil@sha256:0" }));
  assert.notEqual(base, other);
});

test("parseDelegation rejects unknown fields and bad values", () => {
  assert.throws(() => parseDelegation({ ...delegation, extra: 1 }), /unknown field/);
  assert.throws(() => parseDelegation({ ...delegation, max_awake_minutes_per_day: 0 }));
  assert.throws(() => parseDelegation({ ...delegation, max_awake_minutes_per_wake: 500 }));
  assert.throws(() => parseDelegation({ ...delegation, not_after: "soon" }));
  assert.throws(() => parseDelegation(null));
});

test("seal and open round-trip", async () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const sealed = await seal(key, "to-agent", 7, utf8("hello"));
  assert.deepEqual(await open(key, "to-agent", 7, sealed), utf8("hello"));
});

test("open rejects wrong direction, wrong sequence, wrong key and tampering", async () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const sealed = await seal(key, "to-agent", 7, utf8("hello"));
  await assert.rejects(open(key, "to-user", 7, sealed));
  await assert.rejects(open(key, "to-agent", 8, sealed), /out-of-order/);
  await assert.rejects(open(crypto.getRandomValues(new Uint8Array(32)), "to-agent", 7, sealed));

  const flipped = sealed.slice();
  flipped[flipped.length - 1] ^= 1;
  await assert.rejects(open(key, "to-agent", 7, flipped));

  // Rewriting the sequence prefix to replay a message as a later one fails.
  const replayed = sealed.slice();
  replayed[7] = 8;
  await assert.rejects(open(key, "to-agent", 8, replayed));
});
