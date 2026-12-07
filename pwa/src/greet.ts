// What the Djinni says on the welcome screen, when it is tapped or after a
// little while by itself: a speech
// bubble that opens beside it, wherever it happens to be. It asks for a name,
// then offers to get started. Not a modal: the page behind stays usable, and
// Escape, "Not now" or a press anywhere else puts it away.

import { busyButton, h } from "./dom.ts";
import { MAX_NAME } from "./name.ts";

export interface GreetingHost {
  /** The name it has now, or "" if it has none. */
  name(): string;
  /** Keeps a new name and returns it as kept (cleaned), or "" if nothing usable was given. */
  rename(raw: string): string;
  /** The page's own sign-up action. */
  signUp(): Promise<void>;
  opened(): void;
  closed(): void;
}

export interface Greeting {
  toggle(): void;
  /** Opens it unasked, if it is not open: it does not take the focus or scroll the page. */
  offer(): void;
  close(): void;
  /** The Djinni has been picked up: the bubble lets go of it. */
  lift(): void;
  /** The Djinni has come to rest: the bubble finds it again. */
  settle(): void;
}

const GAP = 14;
const MARGIN = 10;

/** `lampEl` is the Djinni's button; the bubble is added beside it, inside the same slot. */
export function greeting(lampEl: HTMLElement, stage: HTMLElement, host: GreetingHost): Greeting {
  let bubble: HTMLElement | null = null;
  const behavior = matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

  const place = () => {
    const slot = lampEl.parentElement;
    if (!bubble || !slot) return;
    const view = stage.getBoundingClientRect();
    const lamp = lampEl.getBoundingClientRect();
    const home = slot.getBoundingClientRect();
    const width = bubble.offsetWidth;
    const height = bubble.offsetHeight;
    const centre = lamp.left + lamp.width / 2;

    const lowest = view.left + stage.clientLeft + MARGIN;
    const left = Math.max(lowest, Math.min(centre - width * 0.22, lowest + stage.clientWidth - 2 * MARGIN - width));
    const below = view.bottom - lamp.bottom;
    const above = lamp.top - view.top;
    const side = below >= height + GAP + MARGIN || below >= above ? "below" : "above";
    const top = side === "below" ? lamp.bottom + GAP : lamp.top - GAP - height;

    bubble.dataset.side = side;
    bubble.style.left = `${Math.round(left - home.left)}px`;
    bubble.style.top = `${Math.round(top - home.top)}px`;
    bubble.style.setProperty("--tail", `${Math.round(Math.max(16, Math.min(centre - left, width - 16)))}px`);
  };

  /** Scrolls the page, and only the page, just far enough to show the whole bubble. */
  const reveal = () => {
    if (!bubble) return;
    const view = stage.getBoundingClientRect();
    const box = bubble.getBoundingClientRect();
    const under = box.bottom + MARGIN - view.bottom;
    const over = view.top + MARGIN - box.top;
    if (under > 0 && over < 0) stage.scrollBy({ top: Math.min(under, -over), behavior });
    else if (over > 0 && under < 0) stage.scrollBy({ top: -Math.min(over, -under), behavior });
  };

  const close = (returnFocus = false) => {
    if (!bubble) return;
    const held = bubble.contains(document.activeElement);
    bubble.remove();
    bubble = null;
    lampEl.setAttribute("aria-expanded", "false");
    document.removeEventListener("keydown", onKey);
    document.removeEventListener("pointerdown", onPress, true);
    if (returnFocus || held) lampEl.focus({ preventScroll: true });
    host.closed();
  };

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    close(true);
  };

  // A press on the Djinni itself is its own business (a tap closes, a drag carries on).
  const onPress = (event: PointerEvent) => {
    const target = event.target as Node | null;
    if (target && (bubble?.contains(target) || lampEl.contains(target))) return;
    close();
  };

  const open = (unasked = false) => {
    // Speaking up unasked, it leaves the focus where the reader has it.
    const focus = (el: HTMLElement) => {
      if (!unasked) el.focus({ preventScroll: true });
    };
    const eyebrow = h("p", { class: "eyebrow" });
    const say = h("div", { class: "bubble-say", id: "djinni-says", "aria-live": "polite" });
    const body = h("div", { class: "bubble-body" });
    const error = h("p", { class: "error", role: "alert" });
    const setError = (message: string) => {
      error.textContent = message;
      place();
    };
    const later = (label: string) => h("button", { class: "btn btn-small btn-quiet", type: "button", onclick: () => close(true) }, label);

    const speak = (lines: string[], ...controls: Node[]) => {
      const name = host.name();
      eyebrow.textContent = name ? `Djinni ${name}` : "Your Djinni";
      say.replaceChildren(...lines.map((line) => h("p", {}, line)));
      body.replaceChildren(...controls);
      error.textContent = "";
      place();
    };

    const ask = (renaming: boolean) => {
      const input = h("input", {
        type: "text",
        maxlength: MAX_NAME,
        value: renaming ? host.name() : null,
        placeholder: "A name",
        "aria-label": "A name for your Djinni",
        autocomplete: "off",
        autocapitalize: "words",
        spellcheck: "false",
        enterkeyhint: "done",
      });
      const form = h(
        "form",
        {
          class: "row",
          onsubmit: (event: Event) => {
            event.preventDefault();
            if (!host.rename(input.value)) return input.focus();
            unasked = false;
            invite(true);
          },
        },
        input,
        h("button", { class: "btn btn-small btn-primary", type: "submit" }, "Name me"),
      );
      speak([renaming ? "What would you like to call me instead?" : "Hello! I'm your Djinni! Would you like to give me a name?"], form, h("div", { class: "bubble-more" }, later("Not now")));
      focus(input);
      if (!unasked) input.select();
    };

    const invite = (justNamed: boolean) => {
      const start = busyButton("Sign up", () => host.signUp(), setError, { class: "btn btn-small btn-primary" });
      speak(
        [
          justNamed ? `Djinni ${host.name()}. I like it!` : `Hello again! I'm Djinni ${host.name()}.`,
          "Shall we get you signed up? No email required: a passkey is all it takes.",
        ],
        h("div", { class: "row" }, start),
        h("div", { class: "bubble-more" }, h("button", { class: "btn btn-small btn-quiet", type: "button", onclick: () => ask(true) }, "Rename"), later("Not now")),
      );
      focus(start);
    };

    bubble = h("div", { class: "bubble", id: "djinni-bubble", role: "dialog", "aria-labelledby": "djinni-says" }, eyebrow, say, body, error);
    lampEl.after(bubble);
    lampEl.setAttribute("aria-expanded", "true");
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress, true);
    host.opened();
    if (host.name()) invite(false);
    else ask(false);
    if (!unasked) reveal();
  };

  lampEl.setAttribute("aria-haspopup", "dialog");
  lampEl.setAttribute("aria-expanded", "false");
  lampEl.setAttribute("aria-controls", "djinni-bubble");

  return {
    toggle: () => (bubble ? close(true) : open()),
    offer: () => {
      if (!bubble) open(true);
    },
    close: () => close(),
    lift() {
      if (bubble) bubble.dataset.away = "true";
    },
    settle() {
      if (!bubble) return;
      place();
      delete bubble.dataset.away;
      reveal();
    },
  };
}
