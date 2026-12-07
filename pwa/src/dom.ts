// A very small element builder. No framework: the app is a handful of screens.

type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, string | number | boolean | null | undefined | ((event: never) => void)>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (typeof value === "function") el.addEventListener(name.replace(/^on/, ""), value as EventListener);
    else if (name === "class") el.className = String(value);
    else el.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

/** Runs an async action from a button: disables it, shows progress, reports failure. */
export function busyButton(label: string, action: () => Promise<void>, onError: (message: string) => void, attrs: Attrs = {}) {
  const button = h("button", { class: "btn", type: "button", ...attrs }, label);
  button.addEventListener("click", async () => {
    if (button.disabled) return;
    button.disabled = true;
    button.dataset.busy = "true";
    onError("");
    try {
      await action();
    } catch (err) {
      onError((err as Error).message || "Something went wrong.");
    } finally {
      button.disabled = false;
      delete button.dataset.busy;
    }
  });
  return button;
}
