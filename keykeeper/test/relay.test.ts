import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { utf8 } from "../../shared/b64.ts";
import { Relay, RelayError } from "../src/relay.ts";
import { Db, MemoryStore } from "../src/store.ts";
import { boot, enrol, PWA_TOKEN } from "./helpers.ts";

test("tokens map to a side, and unknown tokens to neither", () => {
  const kk = boot();
  const { userId, agentRelayToken } = enrol(kk);
  assert.equal(kk.relay.authenticate(userId, PWA_TOKEN), "pwa");
  assert.equal(kk.relay.authenticate(userId, agentRelayToken), "agent");
  assert.equal(kk.relay.authenticate(userId, "guess"), null);
  assert.equal(kk.relay.authenticate("nobody", PWA_TOKEN), null);
});

test("messages flow both ways and stay until acknowledged", () => {
  const kk = boot();
  const { userId } = enrol(kk);
  const a = kk.relay.push(userId, "pwa", "to-agent", utf8("one"));
  const b = kk.relay.push(userId, "pwa", "to-agent", utf8("two"));
  assert.ok(b > a);

  assert.deepEqual(
    kk.relay.pull(userId, "agent", "to-agent", 0).map((m) => m.body),
    [utf8("one"), utf8("two")],
  );
  assert.equal(kk.relay.pull(userId, "agent", "to-agent", a).length, 1);

  kk.relay.ack(userId, "agent", "to-agent", a);
  assert.deepEqual(kk.relay.pull(userId, "agent", "to-agent", 0).map((m) => m.id), [b]);

  kk.relay.push(userId, "agent", "to-user", utf8("reply"));
  assert.deepEqual(kk.relay.pull(userId, "pwa", "to-user", 0).map((m) => m.body), [utf8("reply")]);
});

test("each side can only write its own queue and read the other", () => {
  const kk = boot();
  const { userId } = enrol(kk);
  kk.relay.push(userId, "pwa", "to-agent", utf8("hi"));
  assert.throws(() => kk.relay.push(userId, "agent", "to-agent", utf8("x")), { status: 403 });
  assert.throws(() => kk.relay.push(userId, "pwa", "to-user", utf8("x")), { status: 403 });
  assert.throws(() => kk.relay.pull(userId, "pwa", "to-agent", 0), { status: 403 });
  assert.throws(() => kk.relay.ack(userId, "pwa", "to-agent", 99), { status: 403 });
});

test("only a message to the agent triggers a wake", () => {
  const kk = boot();
  const { userId } = enrol(kk);
  kk.relay.push(userId, "agent", "to-user", utf8("unprompted"));
  assert.deepEqual(kk.wakes, []);
  kk.relay.push(userId, "pwa", "to-agent", utf8("hello"));
  assert.deepEqual(kk.wakes, [userId]);
});

test("size and queue-length caps are enforced", () => {
  const db = new Db(new MemoryStore());
  const relay = new Relay(db, () => {}, { maxMessageBytes: 8, maxQueueLength: 2 });
  assert.throws(() => relay.push("u", "pwa", "to-agent", new Uint8Array(0)), RelayError);
  assert.throws(() => relay.push("u", "pwa", "to-agent", new Uint8Array(9)), { status: 413 });
  relay.push("u", "pwa", "to-agent", new Uint8Array(8));
  relay.push("u", "pwa", "to-agent", new Uint8Array(1));
  assert.throws(() => relay.push("u", "pwa", "to-agent", new Uint8Array(1)), { status: 429 });
});

test("queued messages survive a reboot", () => {
  const store = new MemoryStore();
  const first = boot(store);
  const { userId } = enrol(first);
  first.relay.push(userId, "pwa", "to-agent", utf8("before reboot"));

  const second = boot(store);
  assert.deepEqual(second.relay.pull(userId, "agent", "to-agent", 0).map((m) => m.body), [utf8("before reboot")]);
  const next = second.relay.push(userId, "pwa", "to-agent", utf8("after"));
  assert.equal(next, 2, "ids keep counting");
});

test("the relay module does not import the key store or key release", () => {
  const source = readFileSync(new URL("../src/relay.ts", import.meta.url), "utf8");
  const imports = source.split("\n").filter((line) => /^\s*import\b/.test(line));
  assert.ok(!imports.some((line) => /keystore|keyrelease|bunker/.test(line)), imports.join("\n"));
});
