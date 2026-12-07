# How Djinn works

*Draft for the site. A one-page walkthrough; the full design is in [design.md](design.md).*

## Goal

Djinn are personal agents that keeps working when you are away: it wakes on a
schedule, reads what you connected, and messages you. The goal is to make
that kind of agent "end-to-end encrypted" in the sense that matters for an
agent: **your keys and your data are never in plaintext anywhere except
inside attested confidential computing**, running code you can name. The
operator (me), the cloud and Tinfoil's control plane see only ciphertext and
metadata.

## How

Three pieces run in Tinfoil enclaves, and one runs on your device.

- **Bunker and Perimeter (Tinfoil's).** Each user gets their own pair. The
  Bunker is the agent's machine: it runs Hermes, an open-source agent
  harness, with its memory and an encrypted workspace. The model is Kimi,
  served from Tinfoil's inference enclave. The Perimeter is its only way out: it holds the credentials for
  your connectors and makes the calls, so the agent uses Gmail or GitHub
  without ever seeing a token.
- **Keykeeper (mine, one container).** A persistent agent needs someone to
  hold your keys while you sleep. The keykeeper does that inside an enclave:
  it keeps each user's Bunker keys in memory, wakes the Bunker and Perimeter
  on schedule, checks that they are running the expected release, unlocks
  them, and stops them again. It is also the relay: it stores accounts and
  message ciphertext on an encrypted volume, so those survive a reboot. Keys
  do not: they are never written down.
- **The app (a PWA).** Everything starts from a **passkey**. Your keys are
  derived from it on your device (WebAuthn PRF), and nothing is stored in
  the browser. A passkey signature authorises the agent to work in the
  background for a bounded time: 3 hours a day for 14 days. When that runs
  out the keykeeper stops the agent, erases your keys from its memory, and
  will not take them back until your passkey signs again.

What that gives you:

- **Messages are encrypted between you and your Bunker.** The chat key is
  wrapped to a key the Bunker generates and never passes through the
  keykeeper in the clear. The relay stores only ciphertext.
- **You check the keykeeper before trusting it.** Before sending a key, the
  app verifies the keykeeper's attestation against the release published
  from this repository. The keykeeper in turn checks the Bunker and
  Perimeter by recomputing the configuration it expects and comparing
  digests.
- **Losing your device is not losing your Djinni.** A synced passkey
  re-derives every key on a new device. If the passkey itself is gone, a
  twelve-word recovery phrase, generated on your device and shown once at
  setup, unwraps a copy of your keys that the keykeeper stores but cannot
  read. Lose both and the data is gone: there is no backdoor.
- **It can write first.** Every two hours the keykeeper wakes your Djinni
  with nothing waiting. It looks at what is new in your accounts and writes
  only if something needs you, at most three times a day. A notification
  tells your device that it wrote, and says nothing else: the message stays
  sealed until you open the app.
- **Upgrades are visible, and restarts need you.** A keykeeper restart
  (including every upgrade) loses all keys. Your Djinni stops until you sign
  in again, and on that sign-in the app shows what software changed and the
  evidence for it, before your passkey hands the keys over again.

## Notes

**The cold start is too slow.** Every wake boots two enclaves and verifies
them, which takes minutes. This is a large UX gap for a chat interface.

**There are a few choices I wouldn't make in production.**

- *A multi-tenant keykeeper that is also the relay.* One enclave holds every
  user's keys and also sees everyone's traffic patterns. It is one target
  and one failure domain.
- *Shipping the client as a web page.* The app is re-downloaded on every
  visit and is not attested, so whoever serves it can change it. On three
  screens it holds your owner key. A signed native app, or a reproducible
  build users can pin, would close that.
- *Owner-level keys, on a server, valid indefinitely.* The Bunker's owner
  key is all-or-nothing and does not expire. The keykeeper erases its copy
  when your 14 days end, but that is my code keeping a promise, not
  cryptography: while it holds the key it could do anything an owner can. I
  would much rather the Perimeter and Bunker issued scoped, expiring tokens
  ("start and unlock, until the 21st").

**Driving the Perimeter from code needed its undocumented API.** The
Perimeter is configured through a settings panel that `tinfoil perimeter
open` serves on localhost, over an attested SSH session. There is no
documented API behind it, so I read the panel's source (v0.1.73) and spoke
its protocol. The keykeeper runs the CLI inside its enclave and takes the
session from its output:

```ts
const child = spawn("tinfoil", ["perimeter", "open", site.perimeter, "--identity", site.identity]);
// ...
const match = /http:\/\/127\.0\.0\.1:(\d+)\/app\/#session=([\w-]+)/.exec(line);
resolve({ port: Number(match[1]), session: match[2] });
```

Then it calls the panel's API as the panel would. Reading returns the whole
configuration, the connector catalogue and a revision number; writing is a
list of path edits plus credentials, applied against that revision:

```ts
const headers = { host: local, origin: `http://${local}`, "x-tinfoil-session": panel.session };

const view  = (panel) => perimeterJson(panel, "GET", "/");
const apply = (panel, current, edit) =>
  perimeterJson(panel, "POST", "/policy/edits",
    { changes: edit.changes, credentials: edit.credentials, revision: current.revision });
```

Adding a connector means turning a catalogue preset into that edit, and
first-run setup is the same write the panel's own wizard makes:

```ts
flatten({
  data: { onboarding: { completed: true } },
  connections: {
    network: { preset: "tcp", tcp: { hosts: ["*"] } },
    "package-registries": { preset: "tcp", tcp: { hosts: REGISTRY_HOSTS, ports: [80, 443] } },
  },
  policies: { "network-default": NETWORK_POLICY },
});
// then: default_access.network = web ? "allow" : "off"
```

It works, but it is pinned to one Perimeter release and could break when the
panel changes. A supported API would also let the app talk to the Perimeter
directly, so credentials would not pass through the keykeeper on their way
in.

**Google sign-in needed my own OAuth client.** The Perimeter's catalogue
ships a Google OAuth client of the "desktop app" kind. Google only lets
that kind return to a loopback address (`http://127.0.0.1:…`), which is
right for the panel on your laptop, where the CLI is listening. In Djinn the
panel lives inside the keykeeper's enclave and the user is on a phone:
Google would send the browser to an address where nothing is listening. The
client is also in testing mode, limited to Tinfoil's own test users. So the
deployment brings a "web application" client of its own, registered with the
keykeeper's address as its return URL, and swaps it in whenever a connector
signs in with Google:

```ts
// The deployment's Google client, never one the caller names.
if (usesGoogle(preset)) {
  delete given.client_id;
  delete given.client_secret;
  if (clients.google) Object.assign(given, { client_id: clients.google.id, client_secret: clients.google.secret });
}
```

Ideally, the keykeeper server does not have to interface with the Perimeter 
at all. The client is able to onboard connectors without credentials passing
through the keykeeper.

**Attestation changes are visible, but trust needs more thought.** The app
tells you when the keykeeper, Bunker or Perimeter release changed. That is
the WhatsApp/Signal "security code changed" notice, and it has the same
weakness: almost nobody can judge it. A digest proves *which* code runs, not
that the code is good. Only the keykeeper is checked on your device; the
Bunker and Perimeter are checked by the keykeeper on your behalf. Real trust
would need reproducible builds, a public log of releases, and someone other
than the operator reviewing them.

**Smaller gaps.**

- The agent's own prompt and runner are installed at wake and are not part
  of what is measured.
- The volume's key is managed by Tinfoil, so nothing stored on it is treated
  as secret, and a rolled-back volume or workspace would not be detected.
- The operator still sees metadata: who has an account, when their agent
  wakes, how much they talk. This seems like an unavoidable gap, but
  has an analogue in the E2EE messenger space.
- I did not tune the agent itself: what it does on a wake, how it decides
  to message you, how it reads.
