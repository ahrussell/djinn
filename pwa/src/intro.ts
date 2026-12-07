// What the Djinni asks while it is being set up: what to call it, what to
// call its owner, and what they want help with. A speech card at the top of
// the setup screen, under the title where the Djinni sits. Every question can
// be skipped; the answers go to the agent in its first, sealed prompt.

import { h } from "./dom.ts";
import { MAX_HELP, MAX_NAME, type Intro } from "./name.ts";

export interface IntroHost {
  /** The Djinni's name now, or "". */
  name(): string;
  /** Keeps a new name for the Djinni and returns it as kept, or "". */
  rename(raw: string): string;
  /** The answers so far. */
  intro(): Intro;
  /** Keeps an answer and returns the answers as kept. */
  answer(part: Partial<Intro>): Intro;
}

type Question = "name" | "user" | "help";

export function questions(host: IntroHost): HTMLElement {
  const eyebrow = h("p", { class: "eyebrow" });
  const say = h("div", { class: "bubble-say", "aria-live": "polite" });
  const body = h("div", { class: "bubble-body" });
  const card = h("div", { class: "bubble bubble-inline", role: "group", "aria-label": "Your Djinni asks" }, eyebrow, say, body);

  // Only what has not been answered already (the name may have been given on the welcome page).
  const saved = host.intro();
  const queue: Question[] = [];
  if (!host.name()) queue.push("name");
  if (!saved.user) queue.push("user");
  if (!saved.help) queue.push("help");
  const asked = queue.length;

  const speak = (lines: string[], ...controls: Node[]) => {
    const name = host.name();
    eyebrow.textContent = name ? `Djinni ${name}` : "Your Djinni";
    say.replaceChildren(...lines.map((line) => h("p", {}, line)));
    body.replaceChildren(...controls);
  };

  const done = () => {
    const user = host.intro().user;
    speak([asked === 0 ? "I'm getting ready. This takes a minute or two." : `Thank you${user ? `, ${user}` : ""}. I'll have that with me when I wake.`]);
  };

  const next = () => {
    const question = queue.shift();
    if (!question) return done();
    const field =
      question === "help"
        ? h("textarea", { rows: 3, maxlength: MAX_HELP, placeholder: "Keep an eye on my inbox, remind me what I owe people…", "aria-label": "What you would like help with" })
        : h("input", {
            type: "text",
            maxlength: MAX_NAME,
            placeholder: question === "name" ? "A name" : "Your name",
            "aria-label": question === "name" ? "A name for your Djinni" : "Your name",
            autocomplete: question === "user" ? "given-name" : "off",
            autocapitalize: "words",
            spellcheck: "false",
            enterkeyhint: "next",
          });
    const keep = () => {
      const value = (field as HTMLInputElement | HTMLTextAreaElement).value;
      if (question === "name") host.rename(value);
      else host.answer({ [question]: value });
      next();
    };
    const form = h(
      "form",
      {
        class: question === "help" ? "stack" : "row",
        onsubmit: (event: Event) => {
          event.preventDefault();
          keep();
        },
      },
      field,
      h("button", { class: "btn btn-small btn-primary", type: "submit" }, queue.length ? "Next" : "Done"),
    );
    if (question === "help") {
      field.addEventListener("keydown", (event) => {
        const key = event as KeyboardEvent;
        if (key.key === "Enter" && !key.shiftKey && !key.isComposing) {
          key.preventDefault();
          keep();
        }
      });
    }
    const line = {
      name: "Hello! I'm your Djinni. While I get set up: what would you like to call me?",
      user: host.name() ? `${host.name()}. I like it! And what should I call you?` : "What should I call you?",
      help: "What would you like my help with?",
    }[question];
    speak([line], form, h("div", { class: "bubble-more" }, h("button", { class: "btn btn-small btn-quiet", type: "button", onclick: next }, "Skip")));
    field.focus({ preventScroll: true });
  };

  next();
  return card;
}
