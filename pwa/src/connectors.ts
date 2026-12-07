// The connectors screen: what the Djinni can reach, and signing in to it.
//
// The catalogue and the credentials both live in the user's Perimeter. This
// only draws them and passes what the user types or approves to the
// keykeeper, which hands it to the Perimeter.

import type { Connection, Connector, Connectors, Keykeeper, SignIn } from "./api.ts";
import { busyButton, h } from "./dom.ts";

// Shown before anything is searched for, in this order.
const FEATURED = ["tinfoil", "github", "gmail", "google_calendar", "google_drive", "slack", "linear_mcp", "notion_mcp"];

// Google sign-ins need the keykeeper to bring its own Google client: the one
// in the Perimeter's catalogue is limited to Tinfoil's own testers and cannot
// return to a hosted page. Without it they are left out.
const isGoogle = (entry: Connector) => entry.kind === "signin" && (entry.id === "gmail" || entry.id === "g_suite_admin" || entry.id.startsWith("google_"));
const MAX_RESULTS = 12;
const WATCH_MS = 3000;
const WATCH_LIMIT_MS = 10 * 60_000;

const HOW: Record<Connector["kind"], string> = { key: "API key", signin: "Sign in", code: "Sign in", none: "No sign-in" };
const STATE: Record<Connection["state"], string> = { ready: "Connected", "sign-in": "Sign-in needed", incomplete: "Needs its key" };

/** Which catalogue entries to show for a search, given what is already connected. */
export function pick(catalog: Connector[], connected: Set<string>, query: string, google = false): Connector[] {
  const text = query.trim().toLowerCase();
  if (!google) catalog = catalog.filter((entry) => !isGoogle(entry));
  if (!text) return FEATURED.map((id) => catalog.find((entry) => entry.id === id)).filter((entry): entry is Connector => !!entry && !connected.has(entry.id));
  const starts: Connector[] = [];
  const contains: Connector[] = [];
  for (const entry of catalog) {
    const title = entry.title.toLowerCase();
    if (title.startsWith(text)) starts.push(entry);
    else if (title.includes(text) || entry.id.includes(text)) contains.push(entry);
  }
  return [...starts, ...contains].slice(0, MAX_RESULTS);
}

/** The state and code a sign-in ended with, from the address it ended on. */
export function parseReturn(address: string): { state: string; code?: string; error?: string } {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    throw new Error("That is not an address. Copy the whole line from the address bar.");
  }
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code") ?? undefined;
  const error = url.searchParams.get("error") ?? undefined;
  if (!state || (!code && !error)) throw new Error("That address carries no sign-in code. Copy it from the tab the sign-in ended on.");
  return { state, code, error };
}

export function connectorsPanel(api: Keykeeper, userId: string, token: string, onError: (message: string) => void): HTMLElement {
  let data: Connectors | null = null;
  let query = "";
  let stopWatching = () => {};

  const mine = h("ul", { class: "cards" });
  const found = h("ul", { class: "cards" });
  const hint = h("p", { class: "status" });
  const search = h("input", { type: "text", inputmode: "search", autocomplete: "off", spellcheck: "false", placeholder: "Search connectors", "aria-label": "Search connectors" });
  const web = h("input", { type: "checkbox", id: "web-access" });
  const root = h(
    "div",
    { class: "connectors" },
    h("p", { class: "status" }, "Reading your Perimeter…"),
  );

  const reload = async () => {
    data = await api.connectors(userId, token);
    paint();
  };

  /** Re-reads until the named connection is signed in, or the user moves on. */
  const watch = (name: string, tick?: () => Promise<boolean>) => {
    stopWatching();
    let live = true;
    const started = Date.now();
    stopWatching = () => {
      live = false;
    };
    const step = async () => {
      if (!live || !root.isConnected) return;
      if (Date.now() - started > WATCH_LIMIT_MS) return;
      try {
        const finished = tick ? await tick() : false;
        const fresh = await api.connectors(userId, token);
        if (!live) return;
        const now = fresh.connections.find((connection) => connection.name === name);
        if (finished || now?.state === "ready") {
          data = fresh;
          live = false;
          return paint();
        }
      } catch (err) {
        // A failed sign-in is reported once; a dropped request is retried.
        if (tick) {
          live = false;
          onError((err as Error).message);
          return void reload().catch(() => {});
        }
      }
      setTimeout(step, WATCH_MS);
    };
    setTimeout(step, WATCH_MS);
  };

  /** What the card shows once a sign-in has started. */
  const waiting = (body: HTMLElement, name: string, signIn: SignIn, tab: Window | null) => {
    if (signIn.kind === "code") {
      tab?.close();
      body.replaceChildren(
        h("p", {}, "Enter this code at the provider to approve the sign-in. This page updates when it is done."),
        h("p", { class: "signin-code" }, signIn.code),
        h("div", { class: "row" }, h("a", { class: "btn btn-small", href: signIn.url, target: "_blank", rel: "noopener noreferrer" }, `Open ${new URL(signIn.url).host}`)),
      );
      watch(name, async () => !(await api.connectorPoll(userId, token, signIn.state)).pending);
      return;
    }
    if (tab) tab.location.href = signIn.url;
    // If the browser would not open a tab, the link is the way in.
    const link = h("a", { href: signIn.url, target: "_blank", rel: "noopener noreferrer" }, tab ? "Open the sign-in again" : "Open the sign-in");
    const where = tab ? "in the tab that opened" : "at the link below";
    if (!signIn.paste) {
      body.replaceChildren(h("p", {}, `Approve the sign-in ${where}. This page updates when it is done.`), h("p", {}, link));
      watch(name);
      return;
    }
    // This provider only returns to an address on the user's own machine,
    // where nothing is listening: the user carries the result back.
    const pasted = h("input", { type: "text", autocomplete: "off", spellcheck: "false", placeholder: "http://127.0.0.1:…", "aria-label": "Address the sign-in ended on" });
    const finish = async () => {
      await api.panelSignIn(userId, token, parseReturn(pasted.value));
      await reload();
    };
    body.replaceChildren(
      h("p", {}, `Approve the sign-in ${where}. It will end on an address starting 127.0.0.1 that does not load. Copy that address from the address bar and paste it here.`),
      h("p", {}, link),
      h("div", { class: "row" }, pasted, busyButton("Finish", finish, onError, { class: "btn btn-small" })),
    );
  };

  /**
   * A button that starts a sign-in. The tab is opened in the click itself, or
   * the browser would block it, and pointed at the provider once known.
   */
  const signInButton = (label: string, body: HTMLElement, opensTab: boolean, start: () => Promise<{ name: string; signIn: SignIn | null }>) => {
    const button = h("button", { class: "btn btn-small", type: "button" }, label);
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      button.disabled = true;
      button.dataset.busy = "true";
      onError("");
      const tab = opensTab ? window.open("", "_blank") : null;
      if (tab) tab.opener = null;
      try {
        const { name, signIn } = await start();
        if (signIn) waiting(body, name, signIn, tab);
        else {
          tab?.close();
          await reload();
        }
      } catch (err) {
        tab?.close();
        onError((err as Error).message || "Something went wrong.");
        button.disabled = false;
        delete button.dataset.busy;
      }
    });
    return button;
  };

  const card = (title: string, state: string, on: boolean, note: string, body: HTMLElement) => {
    body.hidden = true;
    const head = h(
      "button",
      {
        class: "card-head",
        type: "button",
        "aria-expanded": "false",
        onclick: () => {
          body.hidden = !body.hidden;
          head.setAttribute("aria-expanded", String(!body.hidden));
          if (!body.hidden) body.querySelector<HTMLElement>("input, button, a")?.focus({ preventScroll: true });
        },
      },
      h("b", {}, title),
      h("span", { class: "state" }, state),
      note ? h("small", {}, note) : null,
    );
    const item = h("li", { class: "card" }, head, body);
    item.dataset.on = String(on);
    return item;
  };

  const connectedCard = (connection: Connection) => {
    const body = h("div", { class: "card-body" });
    const remove = busyButton(
      "Disconnect",
      async () => {
        await api.removeConnector(userId, token, connection.name);
        await reload();
      },
      onError,
      { class: "btn btn-small btn-quiet" },
    );
    const again =
      connection.state === "sign-in" ? signInButton(`Sign in with ${connection.title}`, body, connection.kind !== "code", () => api.connectorSignIn(userId, token, connection.name)) : null;
    body.append(
      h("p", {}, connection.state === "ready" ? "Your Djinni can use this through your Perimeter. It never sees the credential." : "Not usable yet: the sign-in was not finished."),
      h("div", { class: "row" }, again, remove),
    );
    return card(connection.title, STATE[connection.state], connection.state === "ready", "", body);
  };

  const catalogCard = (entry: Connector) => {
    const body = h("div", { class: "card-body" });
    if (entry.kind === "key") {
      const inputs = entry.fields.map((field) =>
        h("input", { type: field.secret ? "password" : "text", autocomplete: "off", spellcheck: "false", placeholder: field.label, "aria-label": field.label, "data-key": field.key }),
      );
      const add = async () => {
        const values = Object.fromEntries(inputs.map((input) => [input.dataset.key!, input.value.trim()]));
        await api.addConnector(userId, token, entry.id, values);
        for (const input of inputs) input.value = "";
        query = "";
        search.value = "";
        await reload();
      };
      const hints = entry.fields.map((field) => field.hint).filter(Boolean);
      body.append(
        h("p", {}, "It goes straight to your Perimeter and stays there. ", hints.join(" ")),
        ...inputs.slice(0, -1).map((input) => h("div", { class: "row" }, input)),
        h("div", { class: "row" }, inputs.at(-1) ?? null, busyButton("Connect", add, onError, { class: "btn btn-small" })),
      );
    } else if (entry.kind === "none") {
      body.append(
        h("p", {}, "Nothing to sign in to."),
        h("div", { class: "row" }, busyButton("Connect", async () => {
          await api.addConnector(userId, token, entry.id, {});
          await reload();
        }, onError, { class: "btn btn-small" })),
      );
    } else {
      body.append(
        h("p", {}, `You approve this at ${entry.title}. The credential goes to your Perimeter, not to your Djinni.`),
        h("div", { class: "row" }, signInButton(`Sign in with ${entry.title}`, body, entry.kind !== "code", () => api.addConnector(userId, token, entry.id, {}))),
      );
    }
    return card(entry.title, HOW[entry.kind], false, entry.group === "mcp" ? "MCP server" : "", body);
  };

  const paintFound = () => {
    if (!data) return;
    const connected = new Set(data.connections.map((connection) => connection.preset));
    const entries = pick(data.catalog, connected, query, data.google === true);
    found.replaceChildren(...entries.map(catalogCard));
    hint.textContent = query.trim() ? (entries.length ? "" : "Nothing in the catalogue matches that.") : `Suggested. Search to see all ${data.catalog.filter((entry) => data!.google === true || !isGoogle(entry)).length}.`;
  };

  const paint = () => {
    if (!data) return;
    mine.replaceChildren(...data.connections.map(connectedCard));
    web.checked = data.web;
    paintFound();
    const parts: (Node | null)[] = [
      data.connections.length ? h("h2", { class: "eyebrow section" }, "Connected") : null,
      data.connections.length ? mine : null,
      h("h2", { class: "eyebrow section" }, "Add a connector"),
      search,
      hint,
      found,
      h("label", { class: "toggle", for: "web-access" }, web, h("span", {}, h("b", {}, "Let it reach the wider web. "), "Off, your Djinni reaches only what is connected here and the package registries.")),
    ];
    root.replaceChildren(...parts.filter((part): part is Node => !!part));
  };

  search.addEventListener("input", () => {
    query = search.value;
    paintFound();
  });
  web.addEventListener("change", async () => {
    web.disabled = true;
    onError("");
    try {
      await api.setWebAccess(userId, token, web.checked);
    } catch (err) {
      web.checked = !web.checked;
      onError((err as Error).message);
    } finally {
      web.disabled = false;
    }
  });

  reload().catch((err) => {
    root.replaceChildren(h("p", { class: "status" }, "Could not read your Perimeter."));
    onError((err as Error).message);
  });
  return root;
}
