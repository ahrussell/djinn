import assert from "node:assert/strict";
import { test } from "node:test";
import type { Connector } from "../src/api.ts";
import { parseReturn, pick } from "../src/connectors.ts";

const entry = (id: string, title: string): Connector => ({ id, title, group: "api", kind: "key", fields: [] });
const catalog = [entry("tinfoil", "Tinfoil"), entry("github", "GitHub"), entry("gitlab", "GitLab"), entry("digitalocean", "DigitalOcean")];

test("with no search, the suggestions leave out what is connected", () => {
  assert.deepEqual(pick(catalog, new Set(["github"]), " ").map((e) => e.id), ["tinfoil"]);
});

test("a search puts titles that start with it first", () => {
  assert.deepEqual(pick(catalog, new Set(), "git").map((e) => e.id), ["github", "gitlab", "digitalocean"]);
  assert.deepEqual(pick(catalog, new Set(), "zzz"), []);
});

test("the pasted address must carry a state and a code or an error", () => {
  assert.deepEqual(parseReturn(" http://127.0.0.1:5000/app/?state=s&code=c "), { state: "s", code: "c", error: undefined });
  assert.deepEqual(parseReturn("http://127.0.0.1:5000/app/?state=s&error=denied"), { state: "s", code: undefined, error: "denied" });
  assert.throws(() => parseReturn("not an address"), /not an address/);
  assert.throws(() => parseReturn("http://127.0.0.1:5000/app/?code=c"), /no sign-in code/);
});

test("Google sign-ins are left out unless the keykeeper has its own client", () => {
  const google: Connector[] = [
    { ...entry("gmail", "Gmail"), kind: "signin" },
    { ...entry("google_calendar", "Google Calendar"), kind: "signin" },
    entry("google_gemini", "Google Gemini"),
  ];
  assert.deepEqual(pick(google, new Set(), "g").map((e) => e.id), ["google_gemini"]);
  assert.deepEqual(pick(google, new Set(), "g", true).map((e) => e.id), ["gmail", "google_calendar", "google_gemini"]);
  assert.deepEqual(pick(google, new Set(), "", true).map((e) => e.id), ["gmail", "google_calendar"]);
});
