import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyAssertion, WebAuthnError } from "../src/webauthn.ts";
import { makePasskey, ORIGIN, RP_ID, signAssertion } from "./helpers.ts";

const challenge = crypto.getRandomValues(new Uint8Array(32));

function expectation(spki: Uint8Array, over: Partial<{ challenge: Uint8Array; origin: string; rpId: string }> = {}) {
  return { spki, challenge, origin: ORIGIN, rpId: RP_ID, ...over };
}

test("accepts a valid assertion", () => {
  const passkey = makePasskey();
  verifyAssertion(signAssertion(passkey, challenge), expectation(passkey.spki));
});

test("rejects a different challenge", () => {
  const passkey = makePasskey();
  const other = crypto.getRandomValues(new Uint8Array(32));
  assert.throws(() => verifyAssertion(signAssertion(passkey, other), expectation(passkey.spki)), /challenge mismatch/);
});

test("rejects another site's assertion", () => {
  const passkey = makePasskey();
  assert.throws(
    () => verifyAssertion(signAssertion(passkey, challenge, { origin: "https://evil.test" }), expectation(passkey.spki)),
    /origin mismatch/,
  );
  assert.throws(
    () => verifyAssertion(signAssertion(passkey, challenge, { rpId: "evil.test" }), expectation(passkey.spki)),
    /relying party mismatch/,
  );
});

test("requires user presence and verification", () => {
  const passkey = makePasskey();
  assert.throws(
    () => verifyAssertion(signAssertion(passkey, challenge, { flags: 0x01 }), expectation(passkey.spki)),
    /not verified/,
  );
  assert.throws(
    () => verifyAssertion(signAssertion(passkey, challenge, { flags: 0x04 }), expectation(passkey.spki)),
    /not present/,
  );
});

test("rejects a registration response passed off as an assertion", () => {
  const passkey = makePasskey();
  assert.throws(
    () => verifyAssertion(signAssertion(passkey, challenge, { type: "webauthn.create" }), expectation(passkey.spki)),
    /not an assertion/,
  );
});

test("rejects a signature from a different passkey or over altered data", () => {
  const passkey = makePasskey();
  const other = makePasskey();
  assert.throws(() => verifyAssertion(signAssertion(other, challenge), expectation(passkey.spki)), /bad signature/);

  const tampered = signAssertion(passkey, challenge);
  tampered.authenticatorData = Uint8Array.from(tampered.authenticatorData);
  tampered.authenticatorData[36]! ^= 1;
  assert.throws(() => verifyAssertion(tampered, expectation(passkey.spki)), WebAuthnError);
});
