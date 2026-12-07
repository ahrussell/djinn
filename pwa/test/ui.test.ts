import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { faviconSvg, iconSvg } from "../icon.ts";
import { shortDigest, summariseProof } from "../src/attest.ts";
import type { KeyValue } from "../src/devpasskey.ts";
import { atRest, caught, inWell, launch, pull, step, type Body, type Bounds } from "../src/fling.ts";
import { DOT, FIGURE_RADIUS, MAX_RADIUS, project, SCALE } from "../src/hypercube.ts";
import { cleanName, forgetName, loadName, markNameTold, MAX_NAME, nameToTell, saveName } from "../src/name.ts";

class MemoryStorage implements KeyValue {
  items = new Map<string, string>();
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
}

// --- The mark ----------------------------------------------------------------

test("no corner of the tesseract is ever drawn outside its bound", () => {
  let furthest = 0;
  // Twenty minutes of turning, sampled well inside the fastest rotation's period.
  for (let t = 0; t < 1200; t += 0.013) for (const p of project(t)) furthest = Math.max(furthest, Math.hypot(p.x, p.y));
  assert.ok(furthest <= MAX_RADIUS, `${furthest} > ${MAX_RADIUS}`);
  // The bound is not slack either: the figure really does come close to it.
  assert.ok(furthest > MAX_RADIUS * 0.9, `${furthest} is far inside ${MAX_RADIUS}`);
});

test("the figure, dots included, fits inside the lamp's circle", () => {
  assert.ok(MAX_RADIUS * SCALE + DOT <= FIGURE_RADIUS + 1e-12);
  assert.ok(FIGURE_RADIUS < 0.5);
});

test("the icons are the mark's still pose", () => {
  assert.equal(readFileSync(new URL("../icon.svg", import.meta.url), "utf8"), iconSvg(), "run `node pwa/icon.ts`");
  assert.equal(readFileSync(new URL("../favicon.svg", import.meta.url), "utf8"), faviconSvg(), "run `node pwa/icon.ts`");
  assert.ok(!faviconSvg().includes("<rect"), "the tab icon has no ground");
});

// --- The name ----------------------------------------------------------------

test("a name is trimmed, flattened to one line and capped", () => {
  assert.equal(cleanName("  Ada  "), "Ada");
  assert.equal(cleanName("Ada\n\tLovelace\u0000"), "Ada Lovelace");
  assert.equal(cleanName("Ad\u200Ba\u202E"), "Ada", "invisible formatting is dropped");
  assert.equal(cleanName("👩‍👩‍👧".repeat(30)), "👩‍👩‍👧".repeat(MAX_NAME), "joined emoji stay whole");
  assert.equal(cleanName(" \n "), "");
  assert.equal(cleanName("<b>Zed</b>"), "<b>Zed</b>", "markup is kept as the text it is");
  assert.equal(cleanName("x".repeat(80)).length, MAX_NAME);
  assert.equal(cleanName("𝒜".repeat(40)), "𝒜".repeat(MAX_NAME), "counted in characters, never cutting one in half");
  assert.equal(cleanName(`${"x".repeat(MAX_NAME - 1)} y`), "x".repeat(MAX_NAME - 1), "no trailing space after the cut");
});

test("the name is kept clean, and an empty one clears it", () => {
  const storage = new MemoryStorage();
  assert.equal(loadName(storage), "");
  assert.equal(saveName(storage, "  Nour \n"), "Nour");
  assert.equal(loadName(storage), "Nour");
  storage.setItem("djinn.name", "  tampered\u0007 with  ");
  assert.equal(loadName(storage), "tampered with");
  assert.equal(saveName(storage, "   "), "");
  assert.equal(loadName(storage), "");
});

test("the agent is told its name once per account, and again if it changes", () => {
  const storage = new MemoryStorage();
  assert.equal(nameToTell(storage, "u1"), null, "no name, nothing to tell");
  saveName(storage, "Ada");
  assert.equal(nameToTell(storage, "u1"), "Your name is Ada.");
  assert.equal(nameToTell(storage, "u1"), "Your name is Ada.", "asking does not mark it told");
  markNameTold(storage, "u1");
  assert.equal(nameToTell(storage, "u1"), null);
  assert.equal(nameToTell(storage, "u2"), "Your name is Ada.", "another account's agent has not heard it");
  saveName(storage, "Grace");
  assert.equal(nameToTell(storage, "u1"), "Your name is Grace.");
  forgetName(storage);
  assert.equal(nameToTell(storage, "u1"), null);
  assert.equal(storage.items.size, 0);
});

// --- The throw ---------------------------------------------------------------

test("a thrown Djinni stays on the page, only ever slows, and comes to rest", () => {
  const bounds: Bounds = { left: 0, top: 0, right: 300, bottom: 600 };
  let body = launch(150, 300, 90_000, -70_000);
  let speed = Math.hypot(body.vx, body.vy);
  assert.ok(speed <= 4200 + 1e-6, "the throw is capped");
  let bounced = false;
  let frames = 0;
  while (!atRest(body)) {
    const before = body;
    body = step(body, bounds, 1 / 60);
    assert.ok(body.x >= bounds.left && body.x <= bounds.right && body.y >= bounds.top && body.y <= bounds.bottom, JSON.stringify(body));
    const now = Math.hypot(body.vx, body.vy);
    assert.ok(now <= speed, "it never speeds up");
    speed = now;
    if (Math.sign(before.vx) !== Math.sign(body.vx)) bounced = true;
    assert.ok(++frames < 60 * 10, "it settles within ten seconds");
  }
  assert.ok(bounced, "it reached an edge and came back");
});

test("a page too small to move in holds the Djinni still", () => {
  const body = step({ x: 5, y: 5, vx: 900, vy: 900 }, { left: 10, top: 10, right: 4, bottom: 4 }, 1 / 60);
  assert.deepEqual([body.x, body.y], [10, 10]);
});

// --- The footer --------------------------------------------------------------

test("the footer says what the proof holds and nothing more", () => {
  const digest = "0123456789abcdef".repeat(4);
  const proof = { pin: "ahrussell/djinn@v0.1.2", repo: "ahrussell/djinn", tag: "v0.1.2", codeDigest: digest, verifiedAt: "2026-12-06T14:02:09Z" };
  const summary = summariseProof(proof, "en-GB");
  assert.equal(summary.release, "ahrussell/djinn v0.1.2");
  assert.equal(summary.url, "https://github.com/ahrussell/djinn/releases/tag/v0.1.2");
  assert.equal(summary.digest, "sha256:01234567…cdef");
  assert.match(summary.checked, /^\d\d:\d\d$/);
  assert.equal(shortDigest(`sha256:${digest}`), "sha256:01234567…cdef");

  // No tag in the report: fall back to the pinned release, or to the repository alone.
  assert.equal(summariseProof({ ...proof, tag: "" }).release, "ahrussell/djinn v0.1.2");
  const byDigest = summariseProof({ ...proof, tag: "", pin: `ahrussell/djinn@sha256:${digest}`, verifiedAt: "not a date" });
  assert.deepEqual([byDigest.release, byDigest.url, byDigest.checked], ["ahrussell/djinn", "https://github.com/ahrussell/djinn", ""]);
});

test("the setup answers reach the agent once, cleaned, and are then dropped", async () => {
  const { firstWords, firstWordsSent, loadIntro, saveIntro } = await import("../src/name.ts");
  const storage = new MemoryStorage();
  assert.equal(firstWords(storage), "", "nothing said, nothing sent");
  saveName(storage, " Alex ");
  saveIntro(storage, { user: "Sam\n" });
  saveIntro(storage, { help: "keep an eye\non my inbox" });
  assert.deepEqual(JSON.parse(firstWords(storage)), { name: "Alex", user: "Sam", help: "keep an eye on my inbox" });
  firstWordsSent(storage, "u1");
  assert.deepEqual(loadIntro(storage), { user: "", help: "" });
  assert.equal(nameToTell(storage, "u1"), null, "the name went with the first words");
});

test("home draws the Djinni in: thrown towards it, it is caught; thrown away, it is not", () => {
  const bounds: Bounds = { left: 4, top: 4, right: 900, bottom: 600 };
  const home = { x: 44, y: 14, reach: 210 };
  /** Flies a throw the way the page does and says where it ended. */
  const fly = (from: Body) => {
    let body = from;
    for (let frame = 0; frame < 60 * 12; frame++) {
      body = step(pull(body, home, 1 / 60), bounds, 1 / 60);
      if (caught(body, home)) return "home";
      if (atRest(body) && !inWell(body, home)) return "page";
    }
    return "never";
  };
  // Towards the top left, at a flick and at a hard throw, on target and a little off.
  for (const [vx, vy] of [[-900, -600], [-2600, -1700], [-1500, -700], [-1100, -1100]]) assert.equal(fly(launch(500, 320, vx!, vy!)), "home", `${vx},${vy}`);
  // Away from it, or nowhere near.
  assert.equal(fly(launch(500, 320, 1500, 900)), "page");
  assert.equal(fly(launch(700, 500, -300, 0)), "page");
  // Let go inside the well with no speed at all, it still ends at home.
  for (const [x, y] of [[200, 100], [60, 180], [240, 20], [10, 10]]) assert.equal(fly(launch(x!, y!, 0, 0)), "home", `${x},${y}`);
  // The pull does nothing outside its reach.
  const far = launch(600, 400, 10, 10);
  assert.deepEqual(pull(far, home, 1 / 60), far);
});
