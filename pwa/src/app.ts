// The Djinn PWA: onboarding, unlock and chat. One file of screens over the
// modules beside it. Keys live in `session` (page memory) and nowhere else;
// localStorage holds only the account id, onboarding progress, the name the
// user gave their Djinni and the sealed chat log.

import { armChallenge } from "../../shared/arm.ts";
import { fromB64u } from "../../shared/b64.ts";
import { delegationChallenge, type Delegation } from "../../shared/delegation.ts";
import { wrapFor } from "../../shared/wrap.ts";
import { ApiError, Keykeeper, type Status } from "./api.ts";
import { summariseProof, verifyKeykeeper, type KeykeeperProof } from "./attest.ts";
import { ChatStore, type Entry } from "./chatstore.ts";
import { DevAuthenticator } from "./devpasskey.ts";
import { connectorsPanel } from "./connectors.ts";
import { busyButton, h } from "./dom.ts";
import { greeting } from "./greet.ts";
import { questions } from "./intro.ts";
import { hypercube, type Hypercube } from "./hypercube.ts";
import { wander, type Wanderer, type WanderEvents } from "./lamp.ts";
import { firstWords, firstWordsSent, forgetName, loadIntro, loadName, markNameTold, nameToTell, saveIntro, saveName } from "./name.ts";
import { deriveOwnerKeys, deriveSessionKeys, relayTokenHash, type OwnerKeys } from "./keys.ts";
import { WebAuthnAuthenticator, type Authenticator, type PrfOutputs } from "./passkey.ts";
import { needsInstall, pushState, turnOff, turnOn, type PushState } from "./notify.ts";
import { generatePhrase, normaliseWord, WORDS, wrapRecovery } from "./phrase.ts";
import { changes, type Change, type Software } from "./upgrade.ts";

type Step = "provision" | "delegate" | "phrase" | "connect" | "done";

interface Account {
  userId: string;
  credentialId: string;
  step: Step;
  /** Whether the first "hello" has been sent to the agent. */
  greeted: boolean;
  connected: string[];
  /** The software that was running when this device last signed in (src/upgrade.ts). */
  seen?: Software;
}

interface Session {
  userId: string;
  credentialId: string;
  chatKey: Uint8Array<ArrayBuffer>;
  relayToken: string;
  /** Present only while a screen that needs the owner key is open. */
  owner?: OwnerKeys;
}

const ACCOUNT_SLOT = "djinn.account";
const DEV_PASSKEY_FLAG = "djinn.devpasskey.on";
const TERMS = { perWake: 10, perDay: 180, days: 14 };

const meta = (name: string) => document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? "";
const api = new Keykeeper(meta("djinn-keykeeper"));
/** The keykeeper release this build trusts. Empty only in local development. */
const RELEASE_PIN = meta("djinn-keykeeper-release");
const stage = document.getElementById("stage")!;
const badge = document.getElementById("badge")!;
const wordmark = document.getElementById("wordmark")!;
const shell = document.querySelector<HTMLElement>(".shell")!;
const markEl = document.getElementById("mark")!;
const mastStatus = document.getElementById("mast-status")!;
const mastAction = document.getElementById("mast-action")!;
const footer = document.getElementById("attest")!;
const devPasskey = new DevAuthenticator(localStorage, location.origin, location.hostname);

let standIn = false;
/** False when the keykeeper is a plain local process with nothing to attest. */
let attested = false;
/** What was verified about the keykeeper, when it is attested. */
let proof: KeykeeperProof | null = null;
/** What runs now: the keykeeper as verified, and what it builds each user's machines from. */
let software: Software = { keykeeper: "", bunker: "", perimeter: "" };
/** The key this keykeeper signs notifications with, if it sends any, and how often it checks in. */
let pushKey: string | null = null;
let tickMinutes = 0;
/** Where this device stands on notifications; refreshed when the chat opens and when it is changed. */
let notifications: PushState = "unsupported";
const NOTIFY_ASKED = "djinn.notify.asked";

/** Turns notifications on for this device and tells the keykeeper where to ping it. */
async function enableNotifications(account: Account): Promise<void> {
  if (!pushKey) throw new Error("This keykeeper sends no notifications.");
  await api.setPush(account.userId, session!.relayToken, await turnOn(pushKey));
  notifications = "on";
}

async function disableNotifications(account: Account): Promise<void> {
  await api.setPush(account.userId, session!.relayToken, null);
  await turnOff();
  notifications = "off";
}

const every = (minutes: number) => (minutes % 60 === 0 ? (minutes === 60 ? "every hour" : `every ${minutes / 60} hours`) : minutes === 1 ? "every minute" : `every ${minutes} minutes`);
let auth: Authenticator = new WebAuthnAuthenticator();
let session: Session | null = null;
let stopChat: (() => void) | null = null;
/** Stops whatever the current screen left running; called when it is replaced. */
let leaveScreen: (() => void) | null = null;

// --- Small helpers ----------------------------------------------------------

function loadAccount(): Account | null {
  try {
    return JSON.parse(localStorage.getItem(ACCOUNT_SLOT) ?? "null");
  } catch {
    return null;
  }
}

function saveAccount(account: Account): void {
  localStorage.setItem(ACCOUNT_SLOT, JSON.stringify(account));
}

function show(...nodes: (Node | null)[]): void {
  stopChat?.();
  stopChat = null;
  leaveScreen?.();
  leaveScreen = null;
  const screen = h("section", { class: "screen" }, nodes);
  stage.replaceChildren(screen);
  roaming(wantRoam);
  wantRoam = false;
  stage.scrollTop = 0;
  screen.querySelector<HTMLElement>("[autofocus]")?.focus({ preventScroll: true });
}

function errorLine() {
  const el = h("p", { class: "error", role: "alert" });
  return { el, set: (message: string) => (el.textContent = message) };
}

type LampState = "asleep" | "waking" | "awake" | "paused";
const cubes = new WeakMap<HTMLElement, Hypercube>();
/** The mark in the header: still, except while the chat shows the Djinni working. */
const mastMark = hypercube(markEl, false);

// The Djinni itself: on the welcome page and through onboarding it lives in
// the title, in place of the mark, and hops around the page (src/lamp.ts).
let roam: Wanderer | null = null;
let djinni: HTMLElement | null = null;
/** Set by a screen before it calls show(): the Djinni roams on that screen. */
let wantRoam = false;
/** What the current screen does when the Djinni is tapped, lifted or lands. */
let djinniEvents: WanderEvents = {};

function roaming(on: boolean): void {
  if (on === (roam !== null)) return;
  if (on) {
    djinni = lamp("asleep", "large", "Your Djinni. Drag to move it.");
    roam = wander(djinni, { shell, stage, mark: markEl }, { tap: () => djinniEvents.tap?.(), lift: () => djinniEvents.lift?.(), rest: () => djinniEvents.rest?.() });
  } else {
    roam!.stop();
    roam = null;
    djinni = null;
  }
}

/** The header's mark and status line in chat: turning while the Djinni wakes or works. */
function mastState(state: LampState | null, text = ""): void {
  if (state) markEl.dataset.state = state;
  else delete markEl.dataset.state;
  mastMark.turn(state === "waking" || state === "awake");
  mastStatus.textContent = text;
  mastStatus.hidden = !text;
}
/** The Djinni speaks up by itself once per visit, this long after the welcome screen appears. */
const GREET_AFTER_MS = 7000;
let greetedUnasked = false;

/** A paused Djinni is still. So is a small sleeping one; the large one turns in its sleep. */
const turns = (el: HTMLElement, state: LampState) => state === "waking" || state === "awake" || (state === "asleep" && el.classList.contains("lamp-large"));

/**
 * The mark with its surroundings: a halftone field behind the tesseract and a
 * ring around it that shows while the Djinni wakes. `label` makes it a button.
 */
function lamp(state: LampState, size: "small" | "large" = "small", label?: string) {
  const el = h(
    label ? "button" : "div",
    { class: `lamp lamp-${size}`, "data-state": state, type: label ? "button" : null, "aria-label": label, "aria-hidden": label ? null : "true" },
    h("i"),
    h("i"),
    h("i"),
  );
  cubes.set(el, hypercube(el.children[1] as HTMLElement, turns(el, state)));
  return el;
}

function setLamp(el: HTMLElement, state: LampState): void {
  if (el.dataset.state === state) return;
  el.dataset.state = state;
  cubes.get(el)?.turn(turns(el, state));
}

/** The header carries the Djinni's name once it has one. */
function paintName(): void {
  const name = loadName(localStorage);
  wordmark.textContent = name ? `Djinni ${name}` : "Djinn";
}

/**
 * The footer: what this page has checked about the keykeeper, and nothing it
 * has not. `problem` replaces it when the check did not finish.
 */
function paintFooter(problem?: string): void {
  const part = (...children: (Node | string)[]) => h("span", {}, children);
  let ok = false;
  let parts: Node[];
  if (problem) parts = [part(problem)];
  else if (proof) {
    const summary = summariseProof(proof);
    ok = true;
    parts = [
      part("Keykeeper verified"),
      part(h("a", { href: summary.url, target: "_blank", rel: "noopener noreferrer", title: `Pinned release ${proof.pin}` }, summary.release)),
      part("code ", h("span", { title: proof.codeDigest }, summary.digest)),
      summary.checked ? part("checked ", h("time", { datetime: proof.verifiedAt }, summary.checked)) : null,
    ].filter((node): node is HTMLSpanElement => node !== null);
  } else if (standIn) parts = [part("Local stand-in keykeeper"), part("not attested")];
  else parts = [part("Keykeeper not attested"), part("this build pins no release to check it against")];
  footer.dataset.ok = String(ok);
  footer.replaceChildren(...parts);
}

function canUseDevPasskey(): boolean {
  return !attested && ["localhost", "127.0.0.1"].includes(location.hostname);
}

function chooseAuthenticator(): void {
  const wantDev = canUseDevPasskey() && (localStorage.getItem(DEV_PASSKEY_FLAG) === "1" || !WebAuthnAuthenticator.available());
  auth = wantDev ? devPasskey : new WebAuthnAuthenticator();
  // Whether the keykeeper is a stand-in is the footer's to say (paintFooter).
  badge.textContent = auth.kind === "dev" ? "software passkey" : "";
  badge.hidden = auth.kind !== "dev";
}

function shortRelease(release: string): string {
  const digest = release.split("sha256:")[1];
  return digest ? `sha256:${digest.slice(0, 12)}${digest.length > 12 ? "…" : ""}` : release;
}

function formatDay(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
}

/** Session keys from a PRF result, plus owner keys if that secret was asked for. */
async function openSession(userId: string, credentialId: string, prf: PrfOutputs): Promise<Session> {
  const keys = await deriveSessionKeys(prf.session!);
  return { userId, credentialId, ...keys, owner: prf.owner ? await deriveOwnerKeys(prf.owner) : undefined };
}

// --- Onboarding frame -------------------------------------------------------

const HOW_IT_WORKS = "/how.html";

const STEPS = ["Passkey", "Setup", "Phrase", "Accounts"];

function frame(step: number, title: string, lede: string | Node, ...body: Node[]) {
  wantRoam = true;
  return [
    h(
      "ol",
      { class: "pips", "aria-label": `Step ${step} of ${STEPS.length}: ${STEPS[step - 1]}` },
      STEPS.map((name, i) => h("li", { "data-state": i + 1 < step ? "done" : i + 1 === step ? "now" : "next" }, name)),
    ),
    h("h1", {}, title),
    typeof lede === "string" ? h("p", { class: "lede" }, lede) : lede,
    ...body,
  ];
}

// --- Welcome and unlock -----------------------------------------------------

function welcome(): void {
  const error = errorLine();
  const existing = busyButton("Log in", () => signIn(null), error.set, { class: "btn btn-primary", autofocus: true });
  const start = busyButton("Sign up", () => enrol(), error.set, { class: "btn" });
  const devToggle = canUseDevPasskey()
    ? h(
        "label",
        { class: "dev-toggle" },
        h("input", {
          type: "checkbox",
          checked: auth.kind === "dev",
          onchange: (event: Event) => {
            localStorage.setItem(DEV_PASSKEY_FLAG, (event.target as HTMLInputElement).checked ? "1" : "0");
            chooseAuthenticator();
          },
        }),
        h("span", {}, "Use a software passkey kept in this browser. For local development only; it protects nothing."),
      )
    : null;

  wantRoam = true;
  show(
    h("p", { class: "eyebrow" }, "Djinn · end-to-end encrypted"),
    h("h1", { class: "display" }, "An always-on personal agent that values your privacy."),
    h(
      "p",
      { class: "lede" },
      "Your Djinni is a proactive agent that stays on top of what you care about, designed with your privacy first. ",
      "The open-sourced agent runs inside of a confidential computing environment, so only you and your Djinni have access to your data, and ",
      h("a", { href: HOW_IT_WORKS, target: "_blank", rel: "noopener noreferrer" }, "here’s how we prove it"),
      ".",
    ),
    h("div", { class: "actions" }, existing, start),
    error.el,
    h(
      "ul",
      { class: "claims" },
      h("li", {}, h("b", {}, "Always has the context."), " Ask it anything and pick up where you left off, even days later."),
      h("li", {}, h("b", {}, "Speaks up when it counts."), " A review waiting on you, a thread that went quiet, a reply you owe."),
      h("li", {}, h("b", {}, "Works while you don't."), " Djinn never clock out."),
    ),
    h("p", { class: "eyebrow section" }, "Private by construction"),
    h("h2", { class: "display display-2" }, "Only you can read it."),
    h(
      "p",
      { class: "lede" },
      "An agent that knows this much about you should answer to no one else. ",
      "Djinn are \u201cend-to-end encrypted\u201d personal assistants: not even the cloud provider can read your conversations or data.",
    ),
    h(
      "ul",
      { class: "claims" },
      h("li", {}, h("b", {}, "Data is always encrypted."), " Keys are protected by secure hardware."),
      h("li", {}, h("b", {}, "The software is open source."), " And we have the receipts to prove that we're running it."),
      h(
        "li",
        {},
        h("b", {}, "The agent never gets app credentials."),
        " App credentials are stored and used on an isolated machine. If the agent is compromised, your credentials won't be exposed.",
      ),
    ),
    devToggle,
  );
  stage.firstElementChild!.classList.add("screen-welcome");
  const light = djinni!;
  const roamer = roam!;
  light.setAttribute("aria-label", "Your Djinni. Press to say hello; drag to move it.");

  // Tapped, or after a little while by itself, the Djinni asks for a name and
  // then offers to get started. It stays put while it is talking.
  let release: (() => void) | null = null;
  const hello = greeting(light, stage, {
    name: () => loadName(localStorage),
    rename: (raw) => {
      const name = saveName(localStorage, raw);
      paintName();
      return name;
    },
    signUp: () => enrol(),
    opened: () => {
      greetedUnasked = true;
      release = roamer.hold();
    },
    closed: () => release?.(),
  });
  djinniEvents = { tap: () => hello.toggle(), lift: () => hello.lift(), rest: () => hello.settle() };
  // It waits its turn if the Djinni is mid-pop or in the reader's hand.
  const speakUp = () => {
    if (greetedUnasked) return;
    if (roamer.idle() && !document.hidden) hello.offer();
    else unasked = window.setTimeout(speakUp, 500);
  };
  let unasked = greetedUnasked ? 0 : window.setTimeout(speakUp, GREET_AFTER_MS);
  leaveScreen = () => {
    window.clearTimeout(unasked);
    hello.close();
    djinniEvents = {};
    light.setAttribute("aria-label", "Your Djinni. Drag to move it.");
  };
}

function unlock(account: Account): void {
  const error = errorLine();
  show(
    lamp("asleep", "large"),
    h("p", { class: "eyebrow" }, "Djinn"),
    h("h1", { class: "display" }, "Welcome back."),
    h("p", { class: "lede" }, "Your conversation is sealed on this device. Your passkey opens it."),
    h(
      "div",
      { class: "actions" },
      busyButton("Unlock with passkey", () => signIn(account), error.set, { class: "btn btn-primary", autofocus: true }),
      h("button", { class: "btn btn-quiet", type: "button", onclick: () => forgetDevice() }, "Use a different account"),
    ),
    error.el,
  );
}

function forgetDevice(ask = true): void {
  if (ask && !confirm("Forget this account on this device? Your Djinni and its data are not deleted; the saved conversation on this device is.")) return;
  const account = loadAccount();
  if (account) localStorage.removeItem(`djinn.chat.${account.userId}`);
  localStorage.removeItem(ACCOUNT_SLOT);
  forgetName(localStorage);
  paintName();
  devPasskey.forget();
  session = null;
  welcome();
}

async function signIn(known: Account | null): Promise<void> {
  // The owner secret is only requested where a screen needs the owner key.
  const needOwner = known !== null && (known.step === "phrase" || known.step === "connect");
  const result = await auth.get({ credentialId: known?.credentialId, owner: needOwner });
  let account = known;
  if (!account) {
    const { userId } = await api.lookup(result.credentialId).catch((err: ApiError) => {
      throw err.status === 404 ? new Error("That passkey is not enrolled with this keykeeper.") : err;
    });
    const status = await api.status(userId);
    account = {
      userId,
      credentialId: result.credentialId,
      step: !status.bunkerRelease ? "provision" : !status.delegation ? "delegate" : "done",
      greeted: true,
      connected: [],
      seen: software,
    };
    saveAccount(account);
  }
  session = await openSession(account.userId, account.credentialId, result.prf);
  resume(account);
}

function resume(account: Account): void {
  if (account.step === "provision" || account.step === "delegate") void setupScreen(account);
  else if (account.step === "phrase") void phraseScreen(account);
  else if (account.step === "connect") connectScreen(account);
  else void chatScreen(account);
}

// --- Steps 1 and 2: passkey, then setup --------------------------------------

function checklist(labels: string[]) {
  const items = labels.map((label) => h("li", { "data-state": "wait" }, h("span", {}, label), h("small")));
  return {
    el: h("ol", { class: "checklist" }, items),
    set(index: number, state: "run" | "done" | "skip" | "fail", note = "") {
      items[index]!.dataset.state = state;
      items[index]!.querySelector("small")!.textContent = note;
    },
  };
}

/** The Perimeter being opened in the background during setup, for the connectors step. */
let panelOpening: ReturnType<Keykeeper["openPanel"]> | null = null;

async function enrol(): Promise<void> {
  const created = await auth.create();
  // Some authenticators return the PRF secrets only on sign-in.
  const prf = created.prf.session && created.prf.owner ? created.prf : (await auth.get({ credentialId: created.credentialId, owner: true })).prf;
  await setupScreen(null, { credentialId: created.credentialId, spki: created.spki, prf });
}

/**
 * What the passkey signs: how long the Djinni may run, on which software, and
 * until when. The keykeeper holds to it; the page says it in a sentence.
 */
function termsFor(release: string): Delegation {
  const notAfter = new Date(Date.now() + TERMS.days * 86_400_000);
  notAfter.setUTCHours(0, 0, 0, 0);
  return { bunker_release: release, max_awake_minutes_per_day: TERMS.perDay, max_awake_minutes_per_wake: TERMS.perWake, not_after: notAfter.toISOString() };
}

const TERMS_LINE = `Your passkey lets your Djinni work in the background: up to ${TERMS.perDay / 60} hours a day, for the next ${TERMS.days} days. Then it asks you again.`;

async function approve(account: Account, release: string): Promise<void> {
  const delegation = termsFor(release);
  const signed = await auth.get({ challenge: await delegationChallenge(delegation), credentialId: account.credentialId, owner: true });
  await api.delegate(account.userId, delegation, signed.credentialId, signed.assertion);
  // The same prompt yields the owner secret the next screens need.
  session = await openSession(account.userId, account.credentialId, signed.prf);
}

/**
 * Setup, in one step: the keys, the Djinni's own sealed machine, and the
 * passkey's approval for it to run. The Djinni asks its questions meanwhile.
 * `fresh` is a passkey just created; without it, an account part-way through.
 */
async function setupScreen(known: Account | null, fresh?: { credentialId: string; spki: Uint8Array; prf: PrfOutputs }): Promise<void> {
  const list = checklist(["Keys made on this device", "Private machine built for your Djinni", "Your approval"]);
  const error = errorLine();
  const actions = h("div", { class: "actions" });
  const again = () => h("button", { class: "btn", type: "button", onclick: () => void setupScreen(loadAccount()) }, "Try again");
  const card = questions({
    name: () => loadName(localStorage),
    rename: (raw) => {
      const name = saveName(localStorage, raw);
      paintName();
      return name;
    },
    intro: () => loadIntro(localStorage),
    answer: (part) => saveIntro(localStorage, part),
  });
  // The Djinni asks the questions itself: on this screen it sits beside what
  // it says, at the top of the page, and does not wander.
  const parts = frame(2, "Setting up", "This takes a minute or two. Nothing leaves this device until the service on the other end has been checked.");
  wantRoam = false;
  show(h("div", { class: "asker" }, lamp("asleep", "large"), card), ...parts, list.el, error.el, actions);

  let account = known;
  let at = 0;
  try {
    list.set(0, "run");
    if (!account) {
      if (!fresh) return welcome();
      const opened = await openSession("", fresh.credentialId, fresh.prf);
      if (attested && !proof) throw new Error("The keykeeper has not been verified, so it gets no keys.");
      const { userId } = await api.enrol({
        credentialId: fresh.credentialId,
        spki: fresh.spki,
        keys: opened.owner!,
        pwaTokenHash: await relayTokenHash(opened.relayToken),
      });
      account = { userId, credentialId: fresh.credentialId, step: "provision", greeted: false, connected: [], seen: software };
      saveAccount(account);
      session = { ...opened, userId };
    }
    list.set(0, "done", proof ? "and the service checked" : "");

    at = 1;
    list.set(1, "run");
    const { bunkerRelease } = await api.provision(account.userId, session!.relayToken);
    list.set(1, "done");
    account.step = "delegate";
    saveAccount(account);
    // Start opening the Perimeter now, so the connectors are ready sooner.
    if (!standIn) {
      const opening = api.openPanel(account.userId, session!.relayToken);
      opening.catch(() => {});
      panelOpening = opening;
    }

    at = 2;
    list.set(2, "run");
    const ready = account;
    actions.replaceChildren(
      busyButton(
        "Approve with passkey",
        async () => {
          await approve(ready, bunkerRelease);
          list.set(2, "done");
          ready.step = "phrase";
          saveAccount(ready);
          await phraseScreen(ready);
        },
        error.set,
        { class: "btn btn-primary" },
      ),
    );
    actions.before(h("p", { class: "fine" }, TERMS_LINE));
  } catch (err) {
    list.set(at, "fail");
    error.set((err as Error).message);
    actions.replaceChildren(again(), h("button", { class: "btn btn-quiet", type: "button", onclick: () => welcome() }, "Start again"));
  }
}

/** Renewing permission that has run out, from the chat. */
async function renewScreen(account: Account): Promise<void> {
  const error = errorLine();
  show(
    h("p", { class: "eyebrow" }, "Permission"),
    h("h1", { class: "display" }, "Keep your Djinni running."),
    h("p", { class: "lede" }, TERMS_LINE),
    h(
      "div",
      { class: "actions" },
      busyButton(
        "Approve with passkey",
        async () => {
          const { bunkerRelease } = await api.provision(account.userId, session!.relayToken);
          await approve(account, bunkerRelease);
          // The keykeeper let go of the keys when the old permission ended.
          if (!(await api.status(account.userId)).armed) await rearm(account);
          await chatScreen(account);
        },
        error.set,
        { class: "btn btn-primary", autofocus: true },
      ),
      h("button", { class: "btn btn-quiet", type: "button", onclick: () => void chatScreen(account) }, "Not now"),
    ),
    error.el,
  );
}

// --- Step 3: recovery phrase ------------------------------------------------

async function phraseScreen(account: Account): Promise<void> {
  if (!session?.owner) return unlock(account);
  const words = await generatePhrase();

  const reveal = () =>
    show(
      ...frame(
        3,
        "Your recovery phrase",
        "If you lose every device and the account your passkey is saved in, these twelve words are the only way back. Write them down and keep them offline.",
      ),
      h("ol", { class: "phrase", translate: "no" }, words.map((word) => h("li", {}, word))),
      h("p", { class: "warn" }, "Anyone who sees these words can take over your Djinni. They are shown once, and Djinn will only ever ask for them on the recovery screen."),
      h("div", { class: "actions" }, h("button", { class: "btn btn-primary", type: "button", autofocus: true, onclick: check }, "I've written them down")),
    );

  const check = () => {
    const picks = [...words.keys()].sort(() => Math.random() - 0.5).slice(0, 3).sort((a, b) => a - b);
    const error = errorLine();
    const inputs = picks.map((index) =>
      h("input", {
        type: "text",
        autocomplete: "off",
        autocapitalize: "none",
        spellcheck: "false",
        list: "bip39",
        "aria-label": `Word ${index + 1}`,
        oninput: (event: Event) => {
          const input = event.target as HTMLInputElement;
          input.dataset.ok = String(normaliseWord(input.value) === words[index]);
        },
      }),
    );
    const confirmButton = busyButton(
      "Confirm",
      async () => {
        if (!inputs.every((input) => input.dataset.ok === "true")) throw new Error("Those don't match what was shown. Check your copy, or go back and look again.");
        const blob = await wrapRecovery(words, { userId: account.userId, ...session!.owner!, chatKey: session!.chatKey });
        await api.putRecoveryBlob(account.userId, session!.relayToken, "phrase", blob);
        account.step = "connect";
        saveAccount(account);
        connectScreen(account);
      },
      error.set,
      { class: "btn btn-primary" },
    );
    show(
      ...frame(3, "Check three words", "To be sure your copy is right."),
      h(
        "div",
        { class: "phrase-check" },
        picks.map((index, i) => h("label", {}, h("span", {}, `Word ${index + 1}`), inputs[i])),
      ),
      h("datalist", { id: "bip39" }, WORDS.map((word) => h("option", { value: word }))),
      h("div", { class: "actions" }, confirmButton, h("button", { class: "btn btn-quiet", type: "button", onclick: reveal }, "Show them again")),
      error.el,
    );
    inputs[0]!.focus();
  };

  reveal();
}

// --- Step 4: accounts -------------------------------------------------------

const PROVIDERS = [
  {
    id: "github",
    name: "GitHub",
    scope: "Read-only: code, issues and pull requests in the repositories you choose.",
    how: "Create a fine-grained personal access token with read-only permissions, limited to chosen repositories, and paste it here.",
    field: "Fine-grained token",
  },
  {
    id: "slack",
    name: "Slack",
    scope: "Read-only: channels and history. It cannot post.",
    how: "Create a private Slack app with read and history scopes, install it to your workspace, and paste its user token here.",
    field: "User token",
  },
  {
    id: "gmail",
    name: "Gmail",
    scope: "Read-only mail. While the app is unverified, Google asks you to reconnect every seven days.",
    how: "You will sign in with Google and grant read-only access. The sign-in code goes straight to your Perimeter.",
    field: null,
  },
];

/**
 * The Perimeter's own settings, served from inside it: which services the
 * Djinni may use, their credentials, and what else it may reach. The
 * keykeeper unlocks the Perimeter and passes the page through; this app
 * never sees what is typed there.
 */
function perimeterScreen(account: Account, onboarding: boolean): void {
  const error = errorLine();
  const slot = h("div", { class: "actions" });
  const note = h("p", { class: "status" });
  const body = h("div", {});
  let open = false;

  const finish = async () => {
    // After onboarding the Djinni wakes straight away and needs the Perimeter
    // running, so it is left to close on its own timer.
    if (open && !onboarding) await api.closePanel(account.userId, session!.relayToken).catch(() => {});
    if (onboarding) {
      account.step = "done";
      saveAccount(account);
      // The owner key is no longer needed: drop it from memory.
      if (session?.owner) {
        session.owner.ownerKey.fill(0);
        session.owner.workspaceKey.fill(0);
        session.owner = undefined;
      }
    }
    await chatScreen(account);
  };
  const done = () => busyButton(onboarding ? "Meet your Djinni" : "Done", finish, error.set, { class: open ? "btn btn-primary" : "btn btn-quiet" });

  const unlock = async () => {
    note.textContent = "Getting your connectors ready. This takes up to a minute.";
    try {
      // Setup may already have started opening it.
      const opening = panelOpening;
      panelOpening = null;
      const { session: panel, expires } = await (opening ?? Promise.reject()).catch(() => api.openPanel(account.userId, session!.relayToken));
      open = true;
      const until = new Date(expires).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
      note.replaceChildren(
        `Unlocked until ${until}. Approvals and finer rules are in `,
        h("a", { href: `${api.base}/app/#session=${panel}`, target: "_blank", rel: "noopener" }, "Tinfoil's own Perimeter panel"),
        ".",
      );
      body.replaceChildren(connectorsPanel(api, account.userId, session!.relayToken, error.set));
      slot.replaceChildren(done());
    } catch (err) {
      note.textContent = "";
      throw err;
    }
  };

  slot.replaceChildren(busyButton("Unlock connectors", unlock, error.set, { class: "btn btn-primary", autofocus: true }), done());

  const intro = "Connect the accounts and services your Djinni may use. Each credential goes to your Perimeter and stays there: your Djinni works through it and never sees one.";
  if (onboarding) {
    show(...frame(4, "Connect your Djinni", intro), body, error.el, slot, note);
    // Nothing to decide before the connectors can be shown: start at once.
    slot.querySelector<HTMLButtonElement>("button")?.click();
  }
  else show(h("p", { class: "eyebrow" }, "Perimeter"), h("h1", { class: "display" }, "Connectors"), h("p", { class: "lede" }, intro), body, error.el, slot, note);
}

function connectScreen(account: Account): void {
  // A real keykeeper has a Perimeter to set up; the stand-in only shows the flow.
  if (!standIn) return perimeterScreen(account, true);
  const cards = PROVIDERS.map((provider) => {
    const state = h("span", { class: "state" });
    const body = h("div", { class: "card-body", hidden: true });
    const card = h("li", { class: "card" });
    const paint = () => {
      const on = account.connected.includes(provider.id);
      card.dataset.on = String(on);
      state.textContent = on ? "Connected · read only" : "Not connected";
      const input = provider.field
        ? h("input", { type: "password", autocomplete: "off", placeholder: provider.field, "aria-label": provider.field })
        : null;
      body.replaceChildren(
        h("p", {}, provider.how),
        on
          ? h("button", { class: "btn btn-small", type: "button", onclick: () => toggle(false) }, "Disconnect")
          : h("div", { class: "row" }, input, h("button", { class: "btn btn-small", type: "button", onclick: () => toggle(true) }, provider.field ? "Connect" : "Sign in with Google")),
      );
    };
    const toggle = (on: boolean) => {
      // No owner session to the Perimeter exists in this build, so nothing
      // typed here is read, sent or stored. Only the flag below is kept.
      account.connected = account.connected.filter((id) => id !== provider.id).concat(on ? [provider.id] : []);
      saveAccount(account);
      paint();
    };
    paint();
    card.append(
      h(
        "button",
        { class: "card-head", type: "button", "aria-expanded": "false", onclick: (event: Event) => {
          body.hidden = !body.hidden;
          (event.currentTarget as HTMLElement).setAttribute("aria-expanded", String(!body.hidden));
        } },
        h("b", {}, provider.name),
        state,
        h("small", {}, provider.scope),
      ),
      body,
    );
    return card;
  });

  show(
    ...frame(
      4,
      "Connect accounts",
      "Each is optional and read-only. Credentials are kept in your Perimeter; your Djinni uses them without ever seeing them.",
    ),
    h(
      "p",
      { class: "warn" },
      "Not wired up in this build. Connecting needs an owner session to the Perimeter, which is not built yet. ",
      "Nothing you type below is read, sent or stored; the buttons only mark the account as connected so you can see the flow.",
    ),
    h("ul", { class: "cards" }, cards),
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        {
          class: "btn btn-primary",
          type: "button",
          onclick: () => {
            account.step = "done";
            saveAccount(account);
            // The owner key is no longer needed: drop it from memory.
            if (session?.owner) {
              session.owner.ownerKey.fill(0);
              session.owner.workspaceKey.fill(0);
              session.owner = undefined;
            }
            void chatScreen(account);
          },
        },
        "Meet your Djinni",
      ),
    ),
  );
}

// --- Chat -------------------------------------------------------------------

async function chatScreen(account: Account): Promise<void> {
  const current = session!;
  const chat = new ChatStore(api, localStorage, current);
  await chat.load();

  let status: Status | null = null;
  let stopped = false;
  let shown = 0;
  // A device that is already subscribed tells the keykeeper again: its
  // record may have been lost, and saying so twice costs nothing.
  void pushState()
    .then(async (now) => {
      notifications = now.state;
      if (pushKey && now.endpoint) await api.setPush(account.userId, current.relayToken, now.endpoint);
    })
    .catch(() => {});
  /** Which banner is on screen, so polling does not rebuild a button mid-click. */
  let bannerKind = "";
  let firstPaint = true;
  let lastNudge = 0;

  const banner = h("div", { class: "banner", hidden: true });
  const thread = h("div", { class: "thread", role: "log", "aria-live": "polite" });
  const typing = h("div", { class: "typing", hidden: true }, h("i"), h("i"), h("i"));
  const error = errorLine();
  const name = loadName(localStorage);
  const input = h("textarea", { rows: 1, placeholder: name ? `Write to ${name}` : "Write to your Djinni", "aria-label": "Message", autofocus: true });
  const sendButton = h("button", { class: "btn btn-primary send", type: "submit", "aria-label": "Send" }, "Send");

  const bubble = (entry: Entry) =>
    h(
      "div",
      { class: `msg msg-${entry.from}` },
      h("p", {}, entry.message.text),
      h("time", {}, new Date(entry.message.ts).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })),
    );

  const paint = () => {
    const visible = chat.entries.filter((entry) => entry.message.kind === "text");
    for (const entry of visible.slice(shown)) thread.append(bubble(entry));
    const grew = visible.length > shown;
    shown = visible.length;
    thread.dataset.empty = String(shown === 0);

    const waiting = chat.awaitingReply();
    const expired = !!status?.delegation && Date.parse(status.delegation.not_after) <= Date.now();
    const spent = !!status?.delegation && status.minutesUsedToday >= status.delegation.max_awake_minutes_per_day;
    // A wake that ended badly stays the latest news until another begins.
    const failed = !!status && !status.awake && !status.waking && ["bunker-error", "wrong-release"].includes(status.lastWake?.result ?? "");
    const state = !status
      ? "asleep"
      : !status.armed || expired
        ? "paused"
        : status.waking || (waiting && !status.awake && !spent && !failed)
          ? "waking"
          : status.awake
            ? "awake"
            : "asleep";
    // A message is waiting but nothing is waking the Djinni (the keykeeper
    // restarted, or an earlier attempt was lost): ask, at most once a minute.
    if (waiting && status && status.armed && !status.awake && !status.waking && !failed && !spent && !expired && Date.now() - lastNudge > 60_000) {
      lastNudge = Date.now();
      void api.wake(account.userId).catch(() => {});
    }
    mastState(
      state,
      {
        paused: "Paused",
        awake: "Awake",
        waking: "Summoning… a minute or two",
        asleep: failed ? "Asleep · could not start" : spent ? "Asleep · today's hours are used up" : "Asleep · wakes when you write",
      }[state],
    );
    typing.hidden = !(waiting && state === "awake");

    const offer = !!pushKey && (notifications === "off" || (notifications === "unsupported" && needsInstall())) && shown > 0 && !localStorage.getItem(NOTIFY_ASKED);
    const kind = expired ? "expired" : status && !status.armed ? "paused" : failed ? "failed" : offer ? "notify" : "";
    if (kind === bannerKind) {
      // Unchanged.
    } else if (kind === "paused") {
      banner.replaceChildren(
        h("p", {}, h("b", {}, "Your Djinni is paused. "), "The keykeeper restarted and no longer holds your keys. Nothing is lost. Re-arming asks for your passkey twice."),
        busyButton("Re-arm", () => rearm(account), error.set, { class: "btn btn-small" }),
      );
    } else if (kind === "failed") {
      const wrong = status!.lastWake!.result === "wrong-release";
      banner.replaceChildren(
        h(
          "p",
          {},
          h("b", {}, "Your Djinni could not start. "),
          wrong
            ? "Its machine is not running the software you approved, so it was given no keys."
            : "Its machine could not be reached and unlocked. Opening Connectors once may fix it.",
        ),
        ...(wrong ? [] : [h("button", { class: "btn btn-small", type: "button", onclick: () => perimeterScreen(account, false) }, "Connectors")]),
        busyButton("Try again", async () => void (await api.wake(account.userId)), error.set, { class: "btn btn-small btn-quiet" }),
      );
    } else if (kind === "notify") {
      const done = () => {
        localStorage.setItem(NOTIFY_ASKED, "1");
        paint();
      };
      const install = notifications === "unsupported";
      banner.replaceChildren(
        h(
          "p",
          {},
          h("b", {}, "Let your Djinni reach you. "),
          install
            ? "On an iPhone, add Djinn to your Home Screen (Share, then Add to Home Screen) and open it from there to get notifications."
            : `It checks in ${tickMinutes ? every(tickMinutes) : "on a schedule"} and writes when something needs you. The notification says only that it wrote.`,
        ),
        ...(install ? [] : [busyButton("Notify me", async () => { await enableNotifications(account); done(); }, error.set, { class: "btn btn-small" })]),
        h("button", { class: "btn btn-small btn-quiet", type: "button", onclick: done }, install ? "OK" : "Not now"),
      );
    } else if (kind === "expired") {
      banner.replaceChildren(
        h("p", {}, h("b", {}, "Permission has run out. "), "The keykeeper has let go of your keys, and your Djinni stays asleep until your passkey approves it again."),
        h("button", { class: "btn btn-small", type: "button", onclick: () => void renewScreen(account) }, "Renew"),
      );
    }
    banner.hidden = kind === "";
    bannerKind = kind;
    const scroller = thread.parentElement;
    if (scroller && (grew || !typing.hidden)) {
      // Jump on first paint (a restored conversation), glide afterwards.
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: firstPaint ? "instant" : "smooth" });
    }
    firstPaint = false;
  };

  /** The request for the chat key that has been answered, so each is answered once. */
  let keyGivenTo = "";
  const sync = async () => {
    try {
      status = await api.status(account.userId);
      // A new agent asks for the chat key with a public key made on its own
      // disk. It is wrapped to that key here: the keykeeper only carries it.
      const wanted = status.chatKeyWanted;
      if (wanted && wanted !== keyGivenTo) {
        await api.giveChatKey(account.userId, current.relayToken, await wrapFor(fromB64u(wanted), current.chatKey));
        keyGivenTo = wanted;
      }
      await chat.receive();
      error.set("");
    } catch (err) {
      error.set(err instanceof ApiError && err.status === 0 ? "Offline: can't reach the keykeeper." : (err as Error).message);
    }
    if (!stopped) paint();
  };

  const send = async () => {
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    input.style.height = "";
    try {
      await chat.send("text", text);
    } catch (err) {
      input.value = text;
      error.set((err as Error).message);
    }
    paint();
    void sync();
  };

  input.addEventListener("input", () => {
    input.style.height = "";
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void send();
    }
  });

  show(
    banner,
    h(
      "div",
      { class: "scroll" },
      h("p", { class: "empty" }, "Sealed between this device and your Djinni. The relay in the middle sees only ciphertext."),
      thread,
      typing,
    ),
    error.el,
    h("form", { class: "composer", onsubmit: (event: Event) => { event.preventDefault(); void send(); } }, input, sendButton),
  );
  stage.classList.add("is-chat");
  // The title is the chat's header: the mark shows the Djinni's state, with Details beside it.
  mastAction.replaceChildren(
    standIn ? "" : h("button", { class: "btn btn-small btn-quiet", type: "button", onclick: () => perimeterScreen(account, false) }, "Add connectors"),
    h("button", { class: "btn btn-small btn-quiet", type: "button", onclick: () => details(account, status) }, "Details"),
  );
  mastState("asleep", "…");

  const timer = window.setInterval(() => void sync(), 1500);
  stopChat = () => {
    stopped = true;
    window.clearInterval(timer);
    stage.classList.remove("is-chat");
    mastAction.replaceChildren();
    mastState(null);
  };

  paint();
  await sync();
  if (!account.greeted && status && (status as Status).armed) {
    // Wakes the agent for its first conversation, with its name and what was
    // said during setup. Sealed like any message, and not shown in the thread.
    await chat.send("hello", firstWords(localStorage)).then(() => {
      account.greeted = true;
      saveAccount(account);
      firstWordsSent(localStorage, account.userId);
    }, (err) => error.set((err as Error).message));
    paint();
  }
  // The name chosen on the welcome screen, told to the agent once per account.
  const telling = nameToTell(localStorage, account.userId);
  if (telling && account.greeted && status && (status as Status).armed && !stopped) {
    await chat.send("text", telling).then(() => markNameTold(localStorage, account.userId), (err) => error.set((err as Error).message));
    paint();
  }
}

async function rearm(account: Account): Promise<void> {
  // First prompt: the owner secret. Second: sign the keykeeper's nonce bound
  // to the exact keys being sent, which are only known after the first.
  const first = await auth.get({ credentialId: account.credentialId, owner: true });
  const fresh = await openSession(account.userId, account.credentialId, first.prf);
  const keys = fresh.owner!;
  const nonce = await api.challenge(account.userId);
  const second = await auth.get({ challenge: await armChallenge(nonce, keys), credentialId: account.credentialId });
  await api.arm(account.userId, keys, second.credentialId, second.assertion);
  keys.ownerKey.fill(0);
  keys.workspaceKey.fill(0);
}

/** The Details row for notifications: where this device stands, and the button that changes it. */
function notifyControl(account: Account): Node {
  const cell = h("span", { class: "notify" });
  const paint = (problem = "") => {
    const text = { on: "On for this device", off: "Off", blocked: "Blocked in your browser's settings", unsupported: needsInstall() ? "Add Djinn to your Home Screen first" : "Not available in this browser" }[notifications];
    const change = async (turn: () => Promise<void>) => {
      await turn();
      paint();
    };
    cell.replaceChildren(
      problem || text,
      notifications === "off" ? busyButton("Turn on", () => change(() => enableNotifications(account)), (problem) => problem && paint(problem), { class: "btn btn-small" }) : "",
      notifications === "on" ? busyButton("Turn off", () => change(() => disableNotifications(account)), (problem) => problem && paint(problem), { class: "btn btn-small btn-quiet" }) : "",
    );
  };
  paint();
  return cell;
}

function details(account: Account, status: Status | null): void {
  const dialog = h("dialog", { class: "sheet" });
  const d = status?.delegation;
  const row = (label: string, value: string | Node) => [h("dt", {}, label), h("dd", {}, value)];
  dialog.append(
    h("h2", {}, "Details"),
    h(
      "dl",
      { class: "terms" },
      row("State", !status ? "Unknown" : !status.armed ? "Paused: keykeeper needs re-arming" : status.awake ? "Awake" : "Asleep"),
      d ? row("Awake today", `${status!.minutesUsedToday} of ${d.max_awake_minutes_per_day} minutes`) : [],
      d ? row("Each wake", `${d.max_awake_minutes_per_wake} minutes at most`) : [],
      d ? row("Permission until", formatDay(d.not_after)) : row("Permission", "None signed"),
      status?.bunkerRelease ? row("Software", h("code", { title: status.bunkerRelease }, shortRelease(status.bunkerRelease))) : [],
      proof ? row("Keykeeper", h("code", { title: `${proof.pin}\ncode ${proof.codeDigest}\nverified ${proof.verifiedAt}` }, `${proof.tag} · verified`)) : [],
      software.bunker ? row("Built from", h("code", { title: `${software.bunker}\n${software.perimeter}` }, `${software.bunker.split("@")[1]} · Perimeter ${software.perimeter.split("@")[1]}`)) : [],
      row("Accounts", account.connected.length ? account.connected.join(", ") : "None connected"),
      tickMinutes ? row("Checks in", every(tickMinutes).replace(/^e/, "E")) : [],
      pushKey ? row("Notifications", notifyControl(account)) : [],
      row("Passkey", auth.kind === "dev" ? "Software passkey (development)" : "Device or synced passkey"),
    ),
    h(
      "div",
      { class: "actions" },
      h("button", { class: "btn", type: "button", onclick: () => { dialog.close(); session = null; unlock(account); } }, "Lock"),
      h("button", { class: "btn btn-quiet", type: "button", onclick: () => { dialog.close(); forgetDevice(); } }, "Forget this device"),
      h("button", { class: "btn btn-quiet", type: "button", autofocus: true, onclick: () => dialog.close() }, "Close"),
    ),
  );
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

// --- When the software has changed --------------------------------------------

const PART = {
  keykeeper: { name: "Keykeeper", does: "Holds your keys while your Djinni works, and carries your sealed messages." },
  bunker: { name: "Djinni's machine", does: "The private machine your Djinni runs in." },
  perimeter: { name: "Perimeter", does: "Keeps your account sign-ins, and is your Djinni's only way out to the internet." },
} as const;

/**
 * Shown at sign-in, before the passkey is asked for, when what runs now is
 * not what this device last saw: what changed, what this page checked for
 * itself and what it is taking on the keykeeper's word, and what continuing
 * will do.
 */
async function upgradeScreen(account: Account, changed: Change[]): Promise<void> {
  const error = errorLine();
  const link = (href: string, text: string) => h("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
  const evidence = (change: Change): (Node | string)[] => {
    if (change.part === "keykeeper") {
      if (!proof) return ["This is a local stand-in, so there was nothing to check."];
      const summary = summariseProof(proof);
      return [
        h("b", {}, "Checked on this device"),
        summary.checked ? ` at ${summary.checked}: ` : ": ",
        "the hardware it runs on attests that it is running exactly the published code for this release (",
        h("code", { title: proof.codeDigest }, summary.digest),
        "). Nothing is sent to a keykeeper that fails this check.",
      ];
    }
    return [
      h("b", {}, "Not checked by this device. "),
      proof
        ? "The keykeeper checked above says this is the version it builds from, and its published code refuses any machine that was not built from Tinfoil's published release under your key."
        : "The local stand-in says this is the version it builds from.",
    ];
  };
  const cards = changed.map((change) =>
    h(
      "li",
      { class: "change" },
      h("p", { class: "eyebrow" }, PART[change.part].name),
      h("p", { class: "change-versions" }, change.from ? h("span", { class: "change-from" }, change.from) : h("span", { class: "change-from" }, "not recorded"), " → ", h("b", {}, change.to)),
      h("p", { class: "fine" }, PART[change.part].does),
      h("p", { class: "change-proof" }, ...evidence(change)),
      proof && (change.release || change.compare)
        ? h(
            "p",
            { class: "change-links" },
            change.release ? link(change.release, "Release notes") : null,
            change.compare ? link(change.compare, `Every change since ${change.from}`) : null,
            link(`https://github.com/${change.repo}`, "Source"),
          )
        : null,
    ),
  );
  const outcome = h("p", { class: "lede" }, "Checking what this means for your Djinni…");
  const actions = h("div", { class: "actions" });
  show(
    h("p", { class: "eyebrow" }, "Before you sign in"),
    h("h1", {}, "The software behind your Djinni has changed."),
    h("p", { class: "lede" }, account.seen ? "It is not what this device saw last time. Your keys have not been sent to it. Here is what changed and what could be checked." : "This device has no record of what was running before. Your keys have not been sent to anything. Here is what is running now and what could be checked."),
    h("ul", { class: "changes" }, cards),
    outcome,
    actions,
    error.el,
  );

  const accept = () => {
    account.seen = software;
    saveAccount(account);
  };
  const later = h("button", { class: "btn btn-quiet", type: "button", onclick: () => unlock(account) }, "Decide later");
  let known = true;
  let armed = false;
  try {
    armed = (await api.status(account.userId)).armed;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) known = false;
    else {
      outcome.textContent = "The keykeeper could not say whether it still knows your account. You can carry on and find out.";
    }
  }
  if (!known) {
    outcome.replaceChildren(
      h("b", {}, "This keykeeper has no record of your account. "),
      "This proof of concept does not carry accounts over to a new keykeeper release, so your Djinni has to be set up again. Doing so removes the conversation saved on this device.",
    );
    actions.replaceChildren(h("button", { class: "btn btn-primary", type: "button", onclick: () => forgetDevice(false) }, "Set up again"), later);
    return;
  }
  if (outcome.textContent?.startsWith("Checking")) {
    outcome.replaceChildren(
      armed
        ? "Your Djinni is still running. Continuing signs you in as usual."
        : "The keykeeper no longer holds your keys, so your Djinni is paused. If you continue you will be asked to re-arm it, which sends your keys to the version above.",
    );
  }
  actions.replaceChildren(
    busyButton(
      "Continue with passkey",
      async () => {
        await signIn(account);
        accept();
      },
      error.set,
      { class: "btn btn-primary" },
    ),
    later,
  );
}

// --- Start ------------------------------------------------------------------

async function boot(): Promise<void> {
  const error = errorLine();
  const retry = h("div", { class: "actions" }, busyButton("Try again", boot, error.set, { class: "btn btn-primary" }));
  // The build decides whether the keykeeper must prove itself, never the
  // keykeeper: one that could opt out by answering "not attested" proves nothing.
  if (RELEASE_PIN && !proof) {
    show(lamp("waking", "large"), h("h1", { class: "display" }, "Checking the keykeeper."), h("p", { class: "lede" }, "Making sure it is the published code, running in an enclave."));
    paintFooter("Checking the keykeeper…");
    try {
      const verified = await verifyKeykeeper(api.base, RELEASE_PIN);
      api.use(verified.fetch);
      proof = verified.proof;
    } catch (err) {
      paintFooter("Keykeeper not verified · nothing was sent to it");
      show(
        lamp("paused", "large"),
        h("h1", { class: "display" }, "The keykeeper could not be verified."),
        h("p", { class: "lede" }, `Djinn expected an enclave running ${RELEASE_PIN} and could not confirm one, so nothing was sent to it. It may be offline, or it may be running something else.`),
        h("p", { class: "error" }, (err as Error).message),
        retry,
        error.el,
      );
      return;
    }
  } else if (!RELEASE_PIN) {
    api.use((url, init) => fetch(url, init));
  }
  try {
    const config = await api.config();
    standIn = config.bunker === "fake";
    attested = config.attested || proof !== null;
    pushKey = config.pushKey ?? null;
    tickMinutes = config.tickMinutes ?? 0;
    if (attested && !proof) throw new ApiError(0, "unpinned");
    // The keykeeper's own release is the one this page verified, never the one it claims.
    const tag = proof ? summariseProof(proof).release.split(" ")[1] ?? "" : "";
    software = {
      keykeeper: proof ? (tag ? `${proof.repo}@${tag}` : "") : config.software?.keykeeper ?? "",
      bunker: config.software?.bunker ?? "",
      perimeter: config.software?.perimeter ?? "",
    };
  } catch (err) {
    const unpinned = err instanceof ApiError && err.message === "unpinned";
    paintFooter(unpinned ? "Keykeeper not verified · this build pins no release to check it against" : proof ? undefined : "Keykeeper unreachable · nothing checked");
    show(
      lamp("paused", "large"),
      h("h1", { class: "display" }, unpinned ? "This build can't check that keykeeper." : "Can't reach the keykeeper."),
      h(
        "p",
        { class: "lede" },
        unpinned
          ? "The keykeeper says it runs in an enclave, but this build names no release to hold it to, so it will not use it."
          : "Djinn needs it to sign in, wake your Djinni and carry messages. Check your connection and try again.",
      ),
      retry,
      error.el,
    );
    return;
  }
  chooseAuthenticator();
  paintFooter();
  const account = loadAccount();
  if (!account) return welcome();
  const changed = changes(account.seen, software);
  if (changed.length) await upgradeScreen(account, changed);
  else unlock(account);
}

paintName();
void boot();
if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js").catch(() => {});
