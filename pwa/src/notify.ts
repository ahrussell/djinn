// Notifications: asking the browser for a push subscription, so the
// keykeeper can ping this device when the Djinni has written.
//
// The ping carries nothing. The service worker shows a fixed line, and the
// message is read, as always, by opening the app and collecting it sealed.

import { fromB64u } from "../../shared/b64.ts";

export type PushState = "unsupported" | "blocked" | "off" | "on";

/** On an iPhone, a web page gets notifications only once it is on the Home Screen. */
export const needsInstall = () => !("PushManager" in globalThis) && /iPhone|iPad/.test(navigator.userAgent);

const supported = () => "serviceWorker" in navigator && "PushManager" in globalThis && "Notification" in globalThis;

async function registration(): Promise<ServiceWorkerRegistration> {
  return navigator.serviceWorker.ready;
}

/** Where this device stands, and its push endpoint when it has one. */
export async function pushState(): Promise<{ state: PushState; endpoint: string | null }> {
  if (!supported()) return { state: "unsupported", endpoint: null };
  if (Notification.permission === "denied") return { state: "blocked", endpoint: null };
  const current = Notification.permission === "granted" ? await (await registration()).pushManager.getSubscription() : null;
  return current ? { state: "on", endpoint: current.endpoint } : { state: "off", endpoint: null };
}

/** Asks for permission and subscribes with the keykeeper's key. Returns the endpoint to give it. */
export async function turnOn(key: string): Promise<string> {
  if (!supported()) throw new Error(needsInstall() ? "Add Djinn to your Home Screen first, then open it from there." : "This browser cannot show notifications.");
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are blocked for this site. Allow them in your browser's settings.");
  const manager = (await registration()).pushManager;
  const wanted = fromB64u(key);
  let current = await manager.getSubscription();
  // A subscription made for another keykeeper's key is of no use to this one.
  const made = current?.options.applicationServerKey;
  if (current && made && !same(new Uint8Array(made), wanted)) {
    await current.unsubscribe();
    current = null;
  }
  current ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(wanted) });
  return current.endpoint;
}

export async function turnOff(): Promise<void> {
  if (!supported()) return;
  await (await (await registration()).pushManager.getSubscription())?.unsubscribe();
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);
