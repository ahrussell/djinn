// The keykeeper's HTTP API, as the PWA uses it.

import { fromB64u, toB64u } from "../../shared/b64.ts";
import type { Delegation } from "../../shared/delegation.ts";
import type { Direction } from "../../shared/seal.ts";
import type { AssertionBytes } from "./passkey.ts";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Status {
  armed: boolean;
  awake: boolean;
  waking: boolean;
  /** How the last wake attempt ended, unless one is under way. */
  lastWake?: { result: string; detail: string; at: number } | null;
  delegation: Delegation | null;
  bunkerRelease: string | null;
  minutesUsedToday: number;
  /** Set while the agent has no chat key yet: the public key (base64url) to wrap it to. */
  chatKeyWanted?: string | null;
}

export interface Connector {
  id: string;
  title: string;
  group: string;
  /** key: paste a credential. signin: approve at the provider. code: enter a code there. none: nothing to give. */
  kind: "key" | "signin" | "code" | "none";
  fields: { key: string; label: string; hint: string; secret: boolean }[];
}

export interface Connection {
  name: string;
  preset: string;
  title: string;
  kind: Connector["kind"];
  /** ready, or what is still missing. */
  state: "ready" | "sign-in" | "incomplete";
  access: string;
}

export interface Connectors {
  /** Whether this keykeeper can offer "Sign in with Google" connectors. */
  google?: boolean;
  ready: boolean;
  /** Whether the Djinni may reach hosts beyond its connections. */
  web: boolean;
  catalog: Connector[];
  connections: Connection[];
}

export type SignIn = { kind: "code"; url: string; code: string; state: string } | { kind: "redirect"; url: string; paste: boolean };

export interface KeyBundle {
  ownerKey: Uint8Array;
  workspaceKey: Uint8Array;
}

/** Only these two: the chat key is never sent to the keykeeper. */
function wireKeys(keys: KeyBundle) {
  return { ownerKey: toB64u(keys.ownerKey), workspaceKey: toB64u(keys.workspaceKey) };
}

function wireAssertion(a: AssertionBytes) {
  return {
    authenticatorData: toB64u(a.authenticatorData),
    clientDataJSON: toB64u(a.clientDataJSON),
    signature: toB64u(a.signature),
  };
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export class Keykeeper {
  #base: string;
  #fetch: Fetch | null = null;

  constructor(base: string) {
    this.#base = base.replace(/\/+$/, "");
  }

  get base(): string {
    return this.#base;
  }

  /**
   * Nothing is sent until this is called. An attested keykeeper gets the
   * verified, encrypted fetch from attest.ts; a local one gets plain fetch.
   */
  use(send: Fetch): void {
    this.#fetch = send;
  }

  async #call<T>(method: string, path: string, options: { json?: unknown; raw?: Uint8Array; token?: string } = {}): Promise<T> {
    const headers: Record<string, string> = {};
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.json !== undefined) headers["content-type"] = "application/json";
    if (!this.#fetch) throw new ApiError(0, "The keykeeper has not been checked yet.");
    let response: Response;
    try {
      response = await this.#fetch(this.#base + path, {
        method,
        headers,
        body: options.raw ? Uint8Array.from(options.raw) : options.json !== undefined ? JSON.stringify(options.json) : undefined,
      });
    } catch {
      throw new ApiError(0, "Could not reach the keykeeper.");
    }
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    if (!response.ok) throw new ApiError(response.status, body.error ?? `The keykeeper answered ${response.status}.`);
    return body as T;
  }

  config() {
    return this.#call<{ bunker: "fake" | "tinfoil"; attested: boolean; software?: { bunker: string; perimeter: string; keykeeper?: string } | null; storage?: { persistent: boolean; detail: string } | null; pushKey?: string | null; tickMinutes?: number }>("GET", "/config");
  }

  enrol(request: { credentialId: string; spki: Uint8Array; keys: KeyBundle; pwaTokenHash: string }) {
    return this.#call<{ userId: string; agentRelayToken: string }>("POST", "/enrol", {
      json: {
        credentialId: request.credentialId,
        spki: toB64u(request.spki),
        pwaTokenHash: request.pwaTokenHash,
        ...wireKeys(request.keys),
      },
    });
  }

  /** Hands over the chat key wrapped for the agent (shared/wrap.ts); the keykeeper cannot open it. */
  giveChatKey(userId: string, token: string, wrapped: Uint8Array) {
    return this.#call<{ ok: true }>("POST", `/chat-key/${userId}`, { token, json: { wrapped: toB64u(wrapped) } });
  }

  provision(userId: string, token: string) {
    return this.#call<{ bunkerRelease: string }>("POST", `/provision/${userId}`, { token });
  }

  /** Opens the Perimeter's settings panel; `session` goes in the panel's URL. */
  openPanel(userId: string, token: string) {
    return this.#call<{ session: string; expires: number }>("POST", `/panel/${userId}`, { token });
  }

  /** Completes a sign-in that returned to an address this browser could not load. */
  panelSignIn(userId: string, token: string, answer: { state: string; code?: string; error?: string }) {
    return this.#call<{ ok: true }>("POST", `/panel/${userId}/sign-in`, { token, json: answer });
  }

  // The routes below need the Perimeter open (openPanel).

  connectors(userId: string, token: string) {
    return this.#call<Connectors>("GET", `/connectors/${userId}`, { token });
  }

  addConnector(userId: string, token: string, preset: string, values: Record<string, string>) {
    return this.#call<{ name: string; signIn: SignIn | null }>("POST", `/connectors/${userId}/add`, { token, json: { preset, values } });
  }

  connectorSignIn(userId: string, token: string, name: string) {
    return this.#call<{ name: string; signIn: SignIn }>("POST", `/connectors/${userId}/sign-in`, { token, json: { name } });
  }

  connectorPoll(userId: string, token: string, state: string) {
    return this.#call<{ pending: boolean }>("POST", `/connectors/${userId}/poll`, { token, json: { state } });
  }

  connectorCancel(userId: string, token: string, state: string) {
    return this.#call<{ ok: true }>("POST", `/connectors/${userId}/cancel`, { token, json: { state } });
  }

  removeConnector(userId: string, token: string, name: string) {
    return this.#call<{ ok: true }>("POST", `/connectors/${userId}/remove`, { token, json: { name } });
  }

  setWebAccess(userId: string, token: string, allow: boolean) {
    return this.#call<{ ok: true }>("POST", `/connectors/${userId}/web`, { token, json: { allow } });
  }

  closePanel(userId: string, token: string) {
    return this.#call<{ ok: true }>("POST", `/panel/${userId}/close`, { token });
  }

  wake(userId: string) {
    return this.#call<{ result: string }>("POST", `/wake/${userId}`);
  }

  delegate(userId: string, delegation: Delegation, credentialId: string, assertion: AssertionBytes) {
    return this.#call<{ delegation: Delegation }>("POST", "/delegate", {
      json: { userId, delegation, credentialId, assertion: wireAssertion(assertion) },
    });
  }

  lookup(credentialId: string) {
    return this.#call<{ userId: string }>("POST", "/lookup", { json: { credentialId } });
  }

  status(userId: string) {
    return this.#call<Status>("GET", `/status/${userId}`);
  }

  async challenge(userId: string): Promise<Uint8Array> {
    return fromB64u((await this.#call<{ nonce: string }>("POST", "/challenge", { json: { userId } })).nonce);
  }

  arm(userId: string, keys: KeyBundle, credentialId: string, assertion: AssertionBytes) {
    return this.#call<{ armed: true }>("POST", "/arm", {
      json: { userId, credentialId, assertion: wireAssertion(assertion), ...wireKeys(keys) },
    });
  }

  /** Where to ping this device when the Djinni has written; null to stop. */
  setPush(userId: string, token: string, endpoint: string | null) {
    return this.#call<Record<string, never>>("POST", `/push/${userId}`, { token, json: { endpoint } });
  }

  putRecoveryBlob(userId: string, token: string, method: string, blob: string) {
    return this.#call<{ ok: true }>("POST", `/recovery/${userId}`, { token, json: { method, blob } });
  }

  relayPush(userId: string, token: string, direction: Direction, sealed: Uint8Array) {
    return this.#call<{ id: number }>("POST", `/relay/${userId}/${direction}`, { token, raw: sealed });
  }

  async relayPull(userId: string, token: string, direction: Direction) {
    const { items } = await this.#call<{ items: { id: number; body: string }[] }>("GET", `/relay/${userId}/${direction}?after=0`, { token });
    return items.map((item) => ({ id: item.id, body: fromB64u(item.body) }));
  }

  relayAck(userId: string, token: string, direction: Direction, upTo: number) {
    return this.#call<{ ok: true }>("POST", `/relay/${userId}/${direction}/ack`, { token, json: { upTo } });
  }
}
