// HTTP surface of the keykeeper service. Two groups of routes that share a
// process and nothing else: key release (enrol, challenge, delegate, arm,
// wake, status) and the relay (everything under /relay/). The Perimeter only
// lets the Bunker reach the /relay/ prefix.

import { PushError, type Push } from "./push.ts";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fromB64u, toB64u } from "../../shared/b64.ts";
import { addEdit, ConnectorError, type OwnClients, pinEdits, removeEdit, modelEdit, setupEdit, signInKey, summarise, webEdit, type Edit, type View } from "./connectors.ts";
import { KeyRelease, KeyReleaseError } from "./keyrelease.ts";
import type { LiveKeys } from "./keystore.ts";
import { parseDirection, Relay, RelayError } from "./relay.ts";
import type { Assertion } from "./webauthn.ts";

const MAX_JSON_BYTES = 256 * 1024;
const MAX_RELAY_BYTES = 128 * 1024;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readBody(req, MAX_JSON_BYTES);
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed;
  } catch {
    // fall through
  }
  throw new HttpError(400, "body must be a JSON object");
}

function str(obj: Record<string, unknown>, field: string): string {
  const value = obj[field];
  if (typeof value !== "string" || value.length === 0) throw new HttpError(400, `missing ${field}`);
  return value;
}

function bytes(obj: Record<string, unknown>, field: string): Uint8Array {
  try {
    return fromB64u(str(obj, field));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, `${field} is not base64url`);
  }
}

function keysFrom(obj: Record<string, unknown>): LiveKeys {
  return {
    ownerKey: bytes(obj, "ownerKey"),
    workspaceKey: bytes(obj, "workspaceKey"),
  };
}

function assertionFrom(obj: Record<string, unknown>): Assertion {
  const a = obj.assertion;
  if (typeof a !== "object" || a === null) throw new HttpError(400, "missing assertion");
  const fields = a as Record<string, unknown>;
  return {
    authenticatorData: bytes(fields, "authenticatorData"),
    clientDataJSON: bytes(fields, "clientDataJSON"),
    signature: bytes(fields, "signature"),
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(json),
    "cache-control": "no-store",
  });
  res.end(json);
}

export interface ServerOptions {
  /** The PWA's origin, allowed to call this service from a browser. */
  corsOrigin?: string;
  /** OAuth clients this deployment brings in place of the Perimeter's own. */
  clients?: OwnClients;
  /** This server's public origin, for sign-ins that return to it. Defaults to the request's host. */
  publicUrl?: string;
  /** "fake" when running against the in-memory Bunker stand-in. */
  bunkerMode?: "fake" | "tinfoil";
  /** Whether this service runs in an enclave a client can attest. */
  attested?: boolean;
  /**
   * The releases this keykeeper builds each user's machines from, as
   * "owner/repo@tag", so the PWA can tell its user when one has changed.
   * `keykeeper` is only for the local stand-in: an attested keykeeper's
   * release comes from its attestation, not from what it says.
   */
  software?: { bunker: string; perimeter: string; keykeeper?: string };
  /** Whether accounts survive a restart, and how the state volume opened or why it did not. */
  storage?: { persistent: boolean; detail: string };
  /** Notifications: where devices are registered and the key they subscribe with. */
  push?: Push;
  /** Minutes between scheduled check-ins; 0 when there are none. */
  tickMinutes?: number;
}

export function createKeykeeperServer(keyRelease: KeyRelease, relay: Relay, options: ServerOptions = {}): Server {
  /** Routes the PWA calls for its own account carry its relay token. */
  function requirePwa(req: IncomingMessage, userId: string): void {
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!token || relay.authenticate(userId, token) !== "pwa") throw new HttpError(401, "unauthorised");
  }

  async function keyRoutes(req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<void> {
    const [route, arg] = parts;
    if (req.method === "GET" && route === "config" && parts.length === 1) {
      return send(res, 200, { bunker: options.bunkerMode ?? "tinfoil", attested: options.attested ?? false, software: options.software ?? null, storage: options.storage ?? null, pushKey: options.push?.publicKey() ?? null, tickMinutes: options.tickMinutes ?? 0 });
    }
    if (req.method === "GET" && route === "status" && arg && parts.length === 2) {
      return send(res, 200, keyRelease.status(arg));
    }
    if (req.method !== "POST") throw new HttpError(405, "method not allowed");

    if (route === "wake" && arg && parts.length === 2) {
      // No body is read: wake takes no parameters.
      return send(res, 202, { result: await keyRelease.wake(arg) });
    }
    if (route === "panel" && arg && parts.length === 2) {
      requirePwa(req, arg);
      const opened = await keyRelease.openPanel(arg);
      // Set the Perimeter up for a Djinni straight away, so it can wake even
      // if its owner never looks at the connectors. Asked for again, and
      // reported, when the connectors are listed.
      await Promise.resolve()
        .then(() => settled(panelFor(arg)))
        .catch(() => {});
      return send(res, 200, opened);
    }
    if (route === "panel" && arg && parts[2] === "sign-in" && parts.length === 3) {
      requirePwa(req, arg);
      const answer = await finishSignIn(panelFor(arg), await readJson(req)).catch((err) => {
        if (err instanceof HttpError) throw err;
        throw new HttpError(502, "the Perimeter panel is not answering");
      });
      if (answer.status >= 200 && answer.status < 300) return send(res, 200, { ok: true });
      // The Perimeter's own words: they say what was wrong with the sign-in.
      throw new HttpError(502, answer.text.trim().slice(0, 300) || `the Perimeter answered ${answer.status}`);
    }
    if (route === "panel" && arg && parts[2] === "close" && parts.length === 3) {
      requirePwa(req, arg);
      await keyRelease.closePanel(arg);
      return send(res, 200, { ok: true });
    }
    if (route === "chat-key" && arg && parts.length === 2) {
      requirePwa(req, arg);
      keyRelease.giveChatKey(arg, bytes(await readJson(req), "wrapped"));
      return send(res, 200, { ok: true });
    }
    if (route === "provision" && arg && parts.length === 2) {
      requirePwa(req, arg);
      return send(res, 200, await keyRelease.provision(arg));
    }
    if (route === "push" && arg && parts.length === 2) {
      requirePwa(req, arg);
      if (!options.push) throw new HttpError(501, "this keykeeper sends no notifications");
      try {
        options.push.subscribe(arg, (await readJson(req)).endpoint ?? null);
      } catch (err) {
        if (err instanceof PushError) throw new HttpError(400, err.message);
        throw err;
      }
      return send(res, 200, {});
    }
    if (route === "recovery" && arg && parts.length === 2) {
      requirePwa(req, arg);
      const body = await readJson(req);
      keyRelease.putRecoveryBlob(arg, str(body, "method"), str(body, "blob"));
      return send(res, 200, { ok: true });
    }
    if (parts.length !== 1) throw new HttpError(404, "not found");
    const body = await readJson(req);
    switch (route) {
      case "enrol": {
        const result = keyRelease.enrol({
          enrolToken: typeof body.enrolToken === "string" ? body.enrolToken : undefined,
          credentialId: str(body, "credentialId"),
          spki: bytes(body, "spki"),
          keys: keysFrom(body),
          pwaTokenHash: str(body, "pwaTokenHash"),
        });
        return send(res, 201, result);
      }
      case "lookup":
        return send(res, 200, keyRelease.lookup(str(body, "credentialId")));
      case "challenge":
        return send(res, 200, { nonce: toB64u(keyRelease.newChallenge(str(body, "userId"))) });
      case "delegate": {
        const delegation = await keyRelease.delegate(
          str(body, "userId"),
          body.delegation,
          str(body, "credentialId"),
          assertionFrom(body),
        );
        return send(res, 200, { delegation });
      }
      case "arm":
        keyRelease.arm(str(body, "userId"), keysFrom(body), str(body, "credentialId"), assertionFrom(body));
        return send(res, 200, { armed: true });
      default:
        throw new HttpError(404, "not found");
    }
  }

  async function relayRoutes(req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<void> {
    // /relay/<userId>/<direction>[/ack]
    const [userId, dirText, action] = parts;
    if (!userId || !dirText || parts.length > 3) throw new HttpError(404, "not found");
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const role = token ? relay.authenticate(userId, token) : null;
    if (!role) throw new HttpError(401, "unauthorised");
    const direction = parseDirection(dirText);

    if (action === undefined && req.method === "POST") {
      const id = relay.push(userId, role, direction, await readBody(req, MAX_RELAY_BYTES));
      return send(res, 201, { id });
    }
    if (action === undefined && req.method === "GET") {
      const after = Number(url.searchParams.get("after") ?? "0");
      if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, "bad after");
      const items = relay.pull(userId, role, direction, after).map((i) => ({ id: i.id, body: toB64u(i.body) }));
      return send(res, 200, { items });
    }
    if (action === "ack" && req.method === "POST") {
      const upTo = (await readJson(req)).upTo;
      if (typeof upTo !== "number" || !Number.isSafeInteger(upTo) || upTo < 0) throw new HttpError(400, "bad upTo");
      relay.ack(userId, role, direction, upTo);
      return send(res, 200, { ok: true });
    }
    throw new HttpError(405, "method not allowed");
  }

  /**
   * The Perimeter's own settings panel, forwarded for a user who opened it.
   * /app/ is the panel's static page; /api/ is the Perimeter's API, which
   * answers only to the session token of an open panel. The keykeeper adds
   * nothing and reads nothing here: it is the pipe between the browser and
   * the attested SSH session that `tinfoil perimeter open` holds.
   */
  function panelProxy(req: IncomingMessage, res: ServerResponse, area: "app" | "api"): void {
    const session = req.headers["x-tinfoil-session"];
    const port = area === "api" ? (typeof session === "string" ? keyRelease.panelPort(session) : null) : keyRelease.anyPanelPort();
    if (!port) {
      res.writeHead(area === "api" ? 401 : 404, { "content-type": "text/plain", "cache-control": "no-store" });
      res.end(area === "api" ? "no open Perimeter panel for this session\n" : "no Perimeter panel is open\n");
      return;
    }
    const local = `127.0.0.1:${port}`;
    const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: local };
    for (const hop of ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"]) delete headers[hop];
    // The panel expects to be asked from its own local address.
    if (headers.origin) headers.origin = `http://${local}`;
    if (headers.referer) headers.referer = `http://${local}/app/`;
    const forward = (body?: Buffer) => {
      if (body) headers["content-length"] = String(body.length);
      const upstream = httpRequest({ host: "127.0.0.1", port, method: req.method, path: req.url, headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      });
      upstream.on("error", () => {
        if (res.headersSent) return res.destroy();
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("the Perimeter panel is not answering\n");
      });
      if (body) upstream.end(body);
      else req.pipe(upstream);
    };
    // Some sign-ins (Google's, with the Perimeter's built-in client) may only
    // return to a loopback address, which is what the panel has when the
    // Tinfoil client forwards it on the user's own machine. Here the page is
    // on this host, and the Perimeter refuses. Only then is the return
    // address replaced with the panel's local one: the browser cannot load
    // that address afterwards, and the user brings it back through
    // /panel/<user>/sign-in below.
    if (req.method === "POST" && typeof session === "string" && /^\/api\/connections\/[^/]+\/sign-in(\?|$)/.test(req.url ?? "")) {
      const panel = { port, session };
      const path = (req.url ?? "").slice("/api".length);
      readBody(req, MAX_JSON_BYTES)
        .then(async (raw) => {
          let answer = await perimeter(panel, "POST", path, raw);
          if (answer.status >= 400 && /loopback/i.test(answer.text)) {
            const parsed = JSON.parse(raw.toString("utf8"));
            parsed.redirect = `http://${local}/app/`;
            answer = await perimeter(panel, "POST", path, Buffer.from(JSON.stringify(parsed)));
          }
          res.writeHead(answer.status, { "content-type": answer.type, "cache-control": "no-store" });
          res.end(answer.text);
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
          res.end("the Perimeter panel is not answering\n");
        });
      return;
    }
    forward();
  }

  type Panel = { port: number; session: string };

  /** One call to the Perimeter's API through a user's open panel. */
  function perimeter(panel: Panel, method: string, path: string, body?: Buffer): Promise<{ status: number; text: string; type: string }> {
    const local = `127.0.0.1:${panel.port}`;
    const headers: Record<string, string | number> = { host: local, origin: `http://${local}`, "x-tinfoil-session": panel.session };
    if (body) Object.assign(headers, { "content-type": "application/json", "content-length": body.length });
    return new Promise((resolve, reject) => {
      const upstream = httpRequest({ host: "127.0.0.1", port: panel.port, method, path: `/api${path}`, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 502, text: Buffer.concat(chunks).toString("utf8"), type: String(res.headers["content-type"] ?? "text/plain") }));
      });
      upstream.on("error", reject);
      upstream.end(body);
    });
  }

  /** The same, as JSON, with the Perimeter's own words when it refuses. */
  async function perimeterJson(panel: Panel, method: string, path: string, body?: unknown): Promise<unknown> {
    const answer = await perimeter(panel, method, path, body === undefined ? undefined : Buffer.from(JSON.stringify(body))).catch(() => {
      throw new HttpError(502, "the Perimeter is not answering");
    });
    if (answer.status < 200 || answer.status >= 300) throw new HttpError(502, answer.text.trim().slice(0, 300) || `the Perimeter answered ${answer.status}`);
    try {
      return JSON.parse(answer.text);
    } catch {
      return null;
    }
  }

  /** Hands the Perimeter the code a sign-in ended with. */
  function finishSignIn(panel: Panel, fields: Record<string, unknown>): Promise<{ status: number; text: string }> {
    const state = str(fields, "state");
    const answer: Record<string, string> = {};
    for (const key of ["code", "client_id", "error"]) if (typeof fields[key] === "string") answer[key] = fields[key] as string;
    return perimeter(panel, "POST", `/sign-in/${encodeURIComponent(state)}`, Buffer.from(JSON.stringify(answer)));
  }

  function panelFor(userId: string): Panel {
    const panel = keyRelease.panelOf(userId);
    if (!panel) throw new HttpError(409, "the Perimeter is not open");
    return panel;
  }

  // Sign-ins that return to this host: which user's Perimeter gets the code.
  const returning = new Map<string, { userId: string; expires: number }>();

  const view = async (panel: Panel): Promise<View> => (await perimeterJson(panel, "GET", "/")) as View;
  const apply = (panel: Panel, current: View, edit: Edit): Promise<unknown> =>
    perimeterJson(panel, "POST", "/policy/edits", { changes: edit.changes, credentials: edit.credentials, revision: current.revision });

  /** The Perimeter as set up for a Djinni: first-run setup done, tool lists accepted. */
  async function settled(panel: Panel): Promise<View> {
    let current = await view(panel);
    if (current.config.data?.onboarding?.completed !== true) {
      await apply(panel, current, setupEdit(current, false));
      current = await view(panel);
    }
    // The deployment's own model key, if it brings one.
    const model = modelEdit(current, options.clients ?? {});
    if (model) {
      await apply(panel, current, model);
      current = await view(panel);
    }
    const pins = pinEdits(current);
    if (pins.length) {
      await apply(panel, current, { changes: pins, credentials: {} });
      current = await view(panel);
    }
    return current;
  }

  /**
   * Starts a sign-in. It should end back here, at /connectors/return; a
   * client that only returns to a loopback address gets the panel's local
   * one, and the user carries the result back by hand (`paste`).
   */
  async function startSignIn(req: IncomingMessage, userId: string, panel: Panel, name: string, key: string) {
    const path = `/connections/${encodeURIComponent(name)}/sign-in`;
    const host = req.headers.host ?? "";
    const origin = options.publicUrl ?? `${/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "http" : "https"}://${host}`;
    let paste = false;
    let answer = await perimeter(panel, "POST", path, Buffer.from(JSON.stringify({ name: key, redirect: `${origin}/connectors/return` })));
    if (answer.status >= 400 && /loopback/i.test(answer.text)) {
      paste = true;
      answer = await perimeter(panel, "POST", path, Buffer.from(JSON.stringify({ name: key, redirect: `http://127.0.0.1:${panel.port}/app/` })));
    }
    if (answer.status < 200 || answer.status >= 300) throw new HttpError(502, answer.text.trim().slice(0, 300) || "the sign-in could not be started");
    const started = JSON.parse(answer.text) as { url?: string; user_code?: string; state?: string };
    if (typeof started.url !== "string") throw new HttpError(502, "the Perimeter gave no sign-in address");
    if (typeof started.user_code === "string") return { kind: "code" as const, url: started.url, code: started.user_code, state: started.state ?? "" };
    const state = new URL(started.url).searchParams.get("state") ?? "";
    const now = Date.now();
    for (const [old, entry] of returning) if (entry.expires < now) returning.delete(old);
    if (state && !paste) returning.set(state, { userId, expires: now + 20 * 60_000 });
    return { kind: "redirect" as const, url: started.url, paste };
  }

  async function connectorRoutes(req: IncomingMessage, res: ServerResponse, parts: string[], url: URL): Promise<void> {
    // GET /connectors/return is where a provider sends the browser back to.
    if (req.method === "GET" && parts.length === 1 && parts[0] === "return") {
      const state = url.searchParams.get("state") ?? "";
      const entry = returning.get(state);
      const page = (status: number, title: string, body: string) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
        res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Djinn</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:18vh auto;padding:0 1.5rem;color:#1d3b3a;background:#fafaf7"><h1 style="font-size:1.4rem">${title}</h1><p>${body}</p>`);
      };
      const panel = entry && entry.expires > Date.now() ? keyRelease.panelOf(entry.userId) : null;
      if (!panel) return page(410, "This sign-in has expired", "Go back to Djinn and start it again.");
      returning.delete(state);
      const fields: Record<string, unknown> = { state };
      for (const key of ["code", "client_id", "error"]) if (url.searchParams.has(key)) fields[key] = url.searchParams.get(key);
      const answer = await finishSignIn(panel, fields).catch(() => null);
      if (!answer || answer.status < 200 || answer.status >= 300) return page(502, "The sign-in did not finish", "Go back to Djinn and try again.");
      return page(200, "Signed in", "Your Perimeter has the credential now. You can close this tab and go back to Djinn.");
    }

    const [userId, action] = parts;
    if (!userId || parts.length > 2) throw new HttpError(404, "not found");
    requirePwa(req, userId);
    const panel = panelFor(userId);
    try {
      if (req.method === "GET" && action === undefined) return send(res, 200, summarise(await settled(panel), options.clients));
      if (req.method !== "POST") throw new HttpError(405, "method not allowed");
      const body = await readJson(req);
      switch (action) {
        case "add": {
          const given: Record<string, string> = {};
          if (body.values && typeof body.values === "object") for (const [key, value] of Object.entries(body.values)) if (typeof value === "string") given[key] = value;
          // The Perimeter refuses an edit made against a stale revision
          // (two tabs, or its own bookkeeping): read again and retry once.
          let edit: ReturnType<typeof addEdit>;
          for (let attempt = 0; ; attempt++) {
            const current = await settled(panel);
            edit = addEdit(current, str(body, "preset"), given, options.clients);
            try {
              await apply(panel, current, edit);
              break;
            } catch (err) {
              if (attempt > 0 || !(err instanceof HttpError) || !/policy changed/i.test(err.message)) throw err;
            }
          }
          const signIn = edit.signIn ? await startSignIn(req, userId, panel, edit.name, edit.signIn) : null;
          return send(res, 200, { name: edit.name, signIn });
        }
        case "sign-in": {
          const name = str(body, "name");
          return send(res, 200, { name, signIn: await startSignIn(req, userId, panel, name, signInKey(await view(panel), name)) });
        }
        case "poll": {
          // A code sign-in finishes when the Perimeter is asked and the provider says yes.
          const answer = (await perimeterJson(panel, "POST", `/sign-in/${encodeURIComponent(str(body, "state"))}`, {})) as { pending?: boolean } | null;
          return send(res, 200, { pending: answer?.pending === true });
        }
        case "cancel":
          await perimeter(panel, "POST", `/sign-in/${encodeURIComponent(str(body, "state"))}`, Buffer.from('{"cancel":true}')).catch(() => null);
          return send(res, 200, { ok: true });
        case "remove": {
          const current = await view(panel);
          await apply(panel, current, removeEdit(current, str(body, "name")));
          return send(res, 200, { ok: true });
        }
        case "web": {
          const current = await settled(panel);
          await apply(panel, current, webEdit(body.allow === true));
          return send(res, 200, { ok: true });
        }
        default:
          throw new HttpError(404, "not found");
      }
    } catch (err) {
      if (err instanceof ConnectorError) throw new HttpError(400, err.message);
      throw err;
    }
  }

  return createServer((req, res) => {
    const area = /^\/(app|api)(\/|$)/.exec(req.url ?? "")?.[1] as "app" | "api" | undefined;
    if (area) return panelProxy(req, res, area);
    if (options.corsOrigin) {
      res.setHeader("access-control-allow-origin", options.corsOrigin);
      res.setHeader("vary", "origin");
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-methods": "GET, POST",
          "access-control-allow-headers": "authorization, content-type",
          "access-control-max-age": "600",
        });
        return res.end();
      }
    }
    const url = new URL(req.url ?? "/", "http://keykeeper");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const handler =
      parts[0] === "relay" ? relayRoutes(req, res, parts.slice(1), url) : parts[0] === "connectors" ? connectorRoutes(req, res, parts.slice(1), url) : keyRoutes(req, res, parts);
    handler.catch((err: unknown) => {
      if (res.headersSent) return res.destroy();
      if (err instanceof HttpError || err instanceof KeyReleaseError || err instanceof RelayError) {
        return send(res, err.status, { error: err.message });
      }
      console.error("unhandled error", err);
      send(res, 500, { error: "internal error" });
    });
  });
}
