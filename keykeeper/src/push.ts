// Notifications: a Web Push with no payload, sent when the agent has written
// to a user who is not looking. The push says only "there is something for
// you"; the message itself stays sealed on the relay until the app opens.
//
// With nothing in the body there is nothing to encrypt (RFC 8291 is for
// payloads), so all this needs is to prove to the push service which
// application server is calling: a short-lived ES256 token (VAPID, RFC 8292).
//
// The signing key is made once and kept with the rest of the state, which is
// not secret. Whoever reads it could send a subscriber empty pings and
// nothing more.

import { createPrivateKey, generateKeyPairSync, sign, type JsonWebKey } from "node:crypto";
import { fromB64u, toB64u } from "../../shared/b64.ts";
import type { Db } from "./store.ts";

/**
 * Hosts a subscription may name. The endpoint comes from the browser, and
 * this server will make a request to it: only the browsers' push services.
 */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.apple\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];

const TOKEN_HOURS = 12;

export class PushError extends Error {}

/** The endpoint, if it is an https address at a known push service. */
export function checkEndpoint(endpoint: unknown): string {
  if (typeof endpoint !== "string" || endpoint.length > 2048) throw new PushError("not a push endpoint");
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new PushError("not a push endpoint");
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password || !PUSH_HOSTS.some((host) => host.test(url.hostname))) {
    throw new PushError("not a known push service");
  }
  return url.href;
}

export interface VapidKey {
  /** The uncompressed P-256 point, base64url: what the browser subscribes with. */
  publicKey: string;
  privateJwk: JsonWebKey;
}

export function newVapidKey(): VapidKey {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(fromB64u(jwk.x!)), Buffer.from(fromB64u(jwk.y!))]);
  return { publicKey: toB64u(point), privateJwk: jwk };
}

/** The Authorization header a push service checks: a signed claim over its own origin. */
export function vapidHeader(key: VapidKey, endpoint: string, contact: string, now: number): string {
  const part = (value: unknown) => toB64u(Buffer.from(JSON.stringify(value)));
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + TOKEN_HOURS * 3600, sub: contact };
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part(claims)}`;
  const signature = sign("sha256", Buffer.from(unsigned), { key: createPrivateKey({ key: key.privateJwk, format: "jwk" }), dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${toB64u(signature)}, k=${key.publicKey}`;
}

export type Post = (url: string, init: { method: "POST"; headers: Record<string, string> }) => Promise<{ status: number }>;

export class Push {
  #db: Db;
  #contact: string;
  #post: Post;
  #now: () => number;

  /** `contact` is an https or mailto address the push service may use to reach the operator. */
  constructor(db: Db, contact: string, post: Post = (url, init) => fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) }), now: () => number = Date.now) {
    this.#db = db;
    this.#contact = contact;
    this.#post = post;
    this.#now = now;
  }

  /** The key browsers subscribe with, made on first use. */
  publicKey(): string {
    if (!this.#db.state.vapid) {
      this.#db.state.vapid = newVapidKey();
      this.#db.commit();
    }
    return this.#db.state.vapid.publicKey;
  }

  /** Records where to reach a user's device, or with null that it is not to be reached. */
  subscribe(userId: string, endpoint: unknown): void {
    const user = this.#db.state.users[userId];
    if (!user) throw new PushError("unknown user");
    user.pushEndpoint = endpoint === null ? null : checkEndpoint(endpoint);
    this.#db.commit();
  }

  /** Pings the user's device, if they asked for that. Never throws. */
  async notify(userId: string): Promise<"sent" | "none" | "gone" | "failed"> {
    const user = this.#db.state.users[userId];
    const endpoint = user?.pushEndpoint;
    if (!user || !endpoint) return "none";
    try {
      this.publicKey();
      const answer = await this.#post(endpoint, {
        method: "POST",
        // Kept by the push service for a day if the device is off. Later than that it is stale.
        headers: { authorization: vapidHeader(this.#db.state.vapid!, endpoint, this.#contact, this.#now()), ttl: "86400", urgency: "normal", "content-length": "0" },
      });
      // The browser dropped the subscription: stop calling it.
      if (answer.status === 404 || answer.status === 410) {
        user.pushEndpoint = null;
        this.#db.commit();
        return "gone";
      }
      return answer.status >= 200 && answer.status < 300 ? "sent" : "failed";
    } catch {
      return "failed";
    }
  }
}
