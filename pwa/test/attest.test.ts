import assert from "node:assert/strict";
import { test } from "node:test";
import { AttestationError, parsePin } from "../src/attest.ts";

test("a pin names a repository and a release", () => {
  assert.deepEqual(parsePin("ahrussell/djinn@v0.1.1"), { repo: "ahrussell/djinn", ref: "v0.1.1" });
  assert.equal(parsePin(`a/b@sha256:${"0".repeat(64)}`).repo, "a/b");
});

test("a pin without a release is refused", () => {
  for (const pin of ["", "ahrussell/djinn", "ahrussell/djinn@", "ahrussell/djinn@main", "djinn@v1", "https://x/y@v1"]) {
    assert.throws(() => parsePin(pin), AttestationError, pin);
  }
});
