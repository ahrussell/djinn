# Djinn: PoC design

Status: draft, 2026-12-06

Djinn are the *E2EE* version of persistent personal agents. Your Djinni is
an agent that keeps working while your devices are offline, on infrastructure
whose operator cannot read your data.

This document scopes a proof-of-concept for this product.

Statements about Tinfoil's platform come from its public docs as read on
2026-12-06. None of them have been tested yet; section 10 lists the ones the
design depends on.

## 1. The claim the PoC must prove

> With my devices offline, an agent woke up, took a useful action for me, and
> went back to sleep. The operator could not read my data, and a modified
> agent could not have obtained my key.

"Woke up" is the part Tinfoil does not provide today. A Bunker that is stopped,
or whose host reboots, must be unlocked by its owner's client. The keykeeper
exists to close that gap.

## 2. Scope

In scope:

- One user, one agent Bunker behind one Perimeter.
- Integrations with external apps/auth via the Perimeter: Gmail, Slack and
  GitHub, all read only.
- A **keykeeper** enclave that starts and unlocks the Bunker under a
  delegation signed by the user's passkey.
- A **PWA** for onboarding and chat.
- A **relay** module in the keykeeper service that carries encrypted messages
  in both directions and forwards encrypted **push notifications**, because a
  Bunker has no inbound address.
- A minimal agent: the Hermes Agent harness, run once per wake, that is
  quiet by default.

Out of scope:

- Writing to external apps (sending mail, posting, commenting).
- Web search or any open-web access.
- More than one user.
- A native app.
- A measured (attested) image for the agent harness.

## 3. Architecture

```
   PWA (passkey; derives keys from it on demand)
     |  enrol, delegate, arm (attested, passkey-signed)
     |  chat ciphertext, push subscription
     |  (account setup only: owner session straight to the Perimeter)
     v
  +-------------------------------------------+
  |      Keykeeper service (one Container)    |
  |  +---------------+  wake  +-------------+  |      untrusted cron
  |  |  key release  | <----- |    relay    |  | <--- POST /wake
  |  |  (holds keys) |        | (ciphertext)|  |
  |  +---------------+        +-------------+  | ---> push service
  +-------------------------------------------+
        | start, verify,            ^
        | unlock, timed stop        | /relay/ paths only
        v                           |
  +---------------------+     +---------------------+
  |    Agent Bunker     | --> |      Perimeter      | --> Tinfoil Inference
  |  runner + Hermes    |     +---------------------+ --> Gmail, Slack, GitHub (read)
  |  /workspace state   |
  +---------------------+
```

| Component | What it is | Who builds it | State |
|---|---|---|---|
| Agent Bunker | Tinfoil confidential VM with an encrypted workspace | Tinfoil (image and harness), us (runner and prompt) | `/workspace/djinn/` |
| Perimeter | Tinfoil enclave: the Bunker's only egress, credential proxy, policy and audit log | Tinfoil | Credentials, policy, audit log |
| Keykeeper service | One Tinfoil Container, two modules: key release (a headless Bunker owner) and the relay (two-way message queue and push forwarder) | Us | Live keys in memory only. On an encrypted volume: delegations, recovery blobs, message queues, push subscription endpoint |
| PWA | Static web app: onboarding, account setup and chat | Us | A passkey. In memory: the chat key while open; the owner key only on three screens (section 4) |
| Cron | Anything that can send an HTTP request | n/a | None |

**The keykeeper's interface:**

| Endpoint | Module | Caller | Authenticated by |
|---|---|---|---|
| `enrol` | Key release | PWA | Passkey registration, over an attested channel. Carries the owner and workspace keys |
| `chat-key/<user>` | Key release | PWA | The PWA's relay token. Carries the chat key wrapped to a public key the Bunker generated; the keykeeper cannot open it |
| `delegate` | Key release | PWA | Passkey assertion over the delegation |
| `arm` | Key release | PWA | Passkey assertion, or proof of the owner key after phrase recovery. Re-sends the keys after a keykeeper reboot |
| `wake/<user>` | Key release | Cron | Nothing. It carries no parameters; the delegation's budget bounds abuse |
| `relay/…` | Relay | PWA and agent | Per-user tokens (section 6) |

**Trade-off: the relay lives in the keykeeper.** This gives one deployment,
no extra host, and keeps the relay's metadata (who talks when) inside an
enclave the PWA already verifies. The cost is that the agent can send bytes
to the process that holds every user's keys. The boundary is kept by
construction:

- The relay module has no access to the key store. Its only call into key
  release is `wake(user)`, the same parameterless trigger cron uses.
- Relay payloads are opaque bytes with a size cap. Nothing in them is parsed.
- The Perimeter's connection to the service is limited to the `relay/` path
  prefix, so the Bunker cannot call the key endpoints.
- The keykeeper stops the Bunker on its own timer; the agent does not ask.

**Trade-off: the keykeeper is multi-tenant.** A per-user keykeeper would cost
as much as leaving the Bunker on, so it has to be shared. The price is
concentration: one enclave holds every user's keys. The small interface and
the relay boundary above are what bound that risk. The PoC stores everything
keyed by user and runs one user.

## 4. Keys and recovery

Every key comes from the passkey. Nothing is stored in the PWA; keys are
re-derived when needed and held in page memory only as long as a screen
needs them.

**Root of authority: the passkey.** Its private key stays in the
authenticator. A delegation is authorised by a WebAuthn assertion whose
challenge is the hash of the delegation, verified by the keykeeper against
the public key registered at enrolment.

**Derivation.** A passkey can return a stable secret for a given input (the
WebAuthn PRF extension). The PWA asks for it with one of two inputs and runs
the result through HKDF:

| PRF input | Derives | Requested on |
|---|---|---|
| `djinn/session/v1` | Chat key, relay token | Every sign-in |
| `djinn/owner/v1` | Bunker owner key (Ed25519), workspace key | Three screens only: enrol, re-arm, connect accounts |

- **Bunker owner key:** the only identity that can open the Bunker and its
  Perimeter. Sent to the keykeeper at enrolment and held there in memory. The
  PWA imports its own copy as non-extractable and wipes the raw bytes when
  the screen closes.
- **Workspace key:** unlocks the Bunker's disk. Derived and sent with the
  owner key.
- **Chat key:** encrypts everything on the relay. The keykeeper is never
  given it. On its first wake the runner generates a P-256 key pair on the
  workspace and asks for the chat key; the PWA wraps it to that public key
  (ECDH, HKDF-SHA-256, AES-256-GCM) and the keykeeper carries the wrapped
  bytes. This keeps chat from an honest keykeeper's memory and logs. It is
  not a defence against a malicious one: the public key reaches the PWA
  through the keykeeper unauthenticated, and the keykeeper has owner access
  to the Bunker anyway.

**Trade-off: the owner key is in the browser on three screens.** That is what
lets the PWA act as the Bunker's owner for account setup, and lets a new
device recover with nothing but the passkey. The cost is that a malicious
PWA build could take the key on those screens. Using a separate PRF input
means ordinary chat sessions never hold it.

### Delegation and wake

```json
{
  "bunker_release": "tinfoilsh/confidential-agent-sandbox@<tag>@sha256:…",
  "max_awake_minutes_per_day": 180,
  "max_awake_minutes_per_wake": 10,
  "not_after": "2026-12-20T00:00:00Z"
}
```

On `wake/<user>` the keykeeper:

1. checks the delegation's expiry and remaining daily budget;
2. starts the Bunker through Tinfoil's API;
3. fetches the Bunker's nonce-bound attestation and compares it with
   `bunker_release`;
4. releases the workspace key, the same way the Tinfoil client does;
5. stops the Bunker when the per-wake time limit expires.

A Bunker running a different release gets no key. Upgrading the Bunker image
requires a new passkey-signed delegation.

**Scheduled check-ins.** The keykeeper wakes each user's agent itself, every
two hours by default (`DJINN_TICK_MINUTES`), spread across the interval so
machines do not all start together. A check-in is the same wake under the
same delegation and budget; afterwards the runner is told nobody wrote, runs
the check-in prompt, and sends a message only if the model's answer is
something other than `NOTHING`, at most three times a day. An agent that is
already awake is in a conversation and is skipped. Each wake is charged its
full ten minutes, so twelve check-ins use 120 of the day's 180. The
`wake/<user>` endpoint remains for an outside trigger, but nothing depends
on one.

When `not_after` passes, the keykeeper zeroes and drops the user's keys,
stops their Bunker if it is awake and closes any open Perimeter panel. It
will not take keys back until the passkey has signed a new delegation, so an
expired permission leaves nothing on the server to misuse. Keys sent at
enrolment are held without this timer until the first delegation is signed.

### Keykeeper storage

The keykeeper mounts a Tinfoil encrypted persistent volume and unlocks it
at boot, so accounts survive a restart or a new release. The volume's key is
a Tinfoil-managed secret, so the volume is treated as readable by the
operator and by Tinfoil: **nothing persisted may be secret.** Everything on
it is public, or already protected by something the user holds:

| Stored | Protected by |
|---|---|
| Delegations | The passkey's signature |
| Recovery blobs (one per additional passkey, one for the phrase) | Encryption to that passkey's PRF-derived key, or to the phrase |
| Registered passkey public keys | Nothing; they are public. Changes need a passkey assertion or proof of the owner key |
| Message queues | The chat key |
| Push subscription endpoints | Nothing; they are not secret |

Live owner and workspace keys are never written to the volume, so whoever
holds the volume's key can read nothing useful.

**Trade-off:** after a keykeeper reboot the live keys are gone. Each user's
agent stays asleep until their next sign-in, which shows a re-arm prompt.
Nothing is lost, but agents pause.

### Recovery

Passkeys are normally synced by their provider (iCloud Keychain, Google
Password Manager, 1Password and similar), and the PRF output is the same on
every device the passkey reaches.

- **New device or lost phone:** sign in with the synced passkey and the keys
  are re-derived. Nothing to fetch.
- **Additional passkeys:** the owner key is fixed in the Bunker's measured
  config and was derived from the original passkey, so another passkey cannot
  derive it. Each additional passkey unwraps a recovery blob instead.
- **Lost passkey provider account:** the recovery phrase.
- **All methods lost:** the data is gone. There is no backdoor.

**Recovery phrase.** Twelve words in the style of a cryptocurrency wallet,
generated in the PWA at onboarding and shown once.

- **Encoding:** 128 random bits in the standard BIP39 English word list,
  which adds a checksum. A mistyped or misordered word is caught before
  recovery is attempted, and entry can autocomplete each word.
- **It is not a wallet seed.** No keys are derived from it. It wraps a
  recovery blob (key derived with PBKDF2, which every browser has built in;
  with 128 bits of entropy, stretching adds nothing), so it can be replaced without changing any
  other key.
- **Recovering with the phrase alone:** on any browser, enter the twelve
  words. The PWA fetches the blob, decrypts it, and proves possession of the
  owner key to the keykeeper over an attested channel. It then registers a
  new passkey, wraps a blob for it, and re-arms.
- **Rotation:** using the phrase replaces it. A user can also regenerate it
  at any time with a passkey.
- **Confirmation:** onboarding does not finish until the user re-enters three
  of the words, chosen at random.

**Trade-off:** account recovery is as strong as the user's passkey provider
account, or the place they keep the phrase. Anyone who sees the twelve words
can take over the account, so the PWA only ever asks for the phrase on the
recovery screen and says so.

## 5. Onboarding

1. Create a passkey.
2. The PWA derives the owner, workspace and chat keys. It verifies the
   keykeeper's attestation with Tinfoil's JS SDK, registers the passkey and
   sends the owner and workspace keys.
3. The keykeeper provisions the Perimeter and Bunker under that owner key,
   completes the Perimeter's first-run setup and installs the runner. It
   reports the Bunker's release, which is only known once it exists because
   the owner key is part of the measured config. The keykeeper does not take
   that release from the control plane: it rebuilds the config from Tinfoil's
   published one for the pinned version, this user's owner public key and the
   disk size, hashes it, and refuses anything that does not match. The same
   check covers the Perimeter.
4. The user approves the first delegation, naming that release, with the
   passkey.
5. The PWA shows the recovery phrase and asks the user to confirm it.
6. Connect accounts: Gmail, Slack, GitHub. Each is optional.
7. A short interview in chat ("what should I keep an eye on?") writes
   `goals.md`. The agent can read the connected accounts while asking.

**Connecting accounts.** Credentials live in the Perimeter and nowhere else.
On this screen the PWA derives the owner key and opens an owner session to
the Perimeter itself, through the browser relay that Tinfoil's own web
terminal and dashboard use. The PWA shows its own "connect" buttons and
writes each connection into the Perimeter over that session, set to Read
only.

| Account | How it connects | Scope requested at the provider |
|---|---|---|
| GitHub | Paste a fine-grained personal access token | Read-only permissions on chosen repositories |
| Slack | Paste the user token of a private Slack app | Read and history scopes; no `chat:write` |
| Gmail | Sign in with Google through our own OAuth client, whose redirect address is a fixed path on the PWA. The PWA hands the sign-in code to the Perimeter | Read-only Gmail scope |

Asking for read-only scopes at the provider as well as setting Read only in
the Perimeter means a Perimeter misconfiguration alone cannot enable writes.

Limits for the PoC: while our Google client is unverified, Gmail must be
reconnected every seven days. Slack may need a workspace admin to approve
the app.

## 6. Chat, relay and notifications

**Chat:**

- The PWA encrypts each message with the chat key and posts it to the relay.
- The relay calls `wake`. The agent pulls messages through the Perimeter,
  replies, and posts the encrypted reply back.
- The PWA shows "waking up" while the Bunker boots.
- Messages from background ticks are ordinary chat messages from the agent.
- Chat can edit goals and correct what the agent remembers. It cannot change
  Perimeter policy or the delegation.

**The relay.** It only ever handles ciphertext.

| Queue | Written by | Read by |
|---|---|---|
| `to-agent` | PWA | Agent, through the Perimeter's relay connection |
| `to-user` | Agent | PWA |

- Every message is sealed with the chat key and carries a per-direction
  sequence number, so the relay cannot read, forge or silently reorder
  messages. It can drop or delay them, which is a liveness failure only.
- The PWA authenticates with a token derived from the passkey. The agent
  authenticates with a token the Perimeter holds as a credential, so the
  agent never sees it.
- A write to `to-agent` makes the relay call `wake`.
- Queues live on the keykeeper's volume, so undelivered messages survive a
  reboot.

**Push notifications.** A notification carries no content: it is a Web Push
with an empty body, sent by the keykeeper.

1. The PWA asks the browser for a push subscription, using the keykeeper's
   VAPID public key (from `/config`), and sends the keykeeper the endpoint.
   Only the browsers' own push services are accepted as endpoints.
2. When the agent writes to a user whose app has not collected messages in
   the last ten seconds, the relay asks for a notification.
3. The keykeeper posts an empty request to the endpoint, signed with its
   VAPID key. The service worker shows a fixed line ("Your Djinni has
   something for you"), and the message is read by opening the app.

The push service (Apple, Google or Mozilla) learns timing and nothing else,
and there is no notification text to protect. The VAPID key is kept with the
keykeeper's other state, which is not secret: whoever reads it could send a
subscriber empty pings. An earlier design had the runner encrypt the
notification text to the subscription; that put message content, however
sealed, in front of the push service for no gain. On iOS, push needs the PWA installed to the Home Screen.

## 7. The agent

The agent is deliberately small. It is Hermes Agent, an open-source harness
built for long-lived personal agents, run once per wake on `kimi-k3-1-pro`.
Djinn adds a prompt, a few files and a thin runner. Everything that touches
an external app goes through the Perimeter.

Hermes ships in the Bunker image (checked in milestone 0 on release
`v0.1.51`), so nothing is installed at provisioning and its version is fixed
by the attested release. If it turns out not to run one-shot behind the
Perimeter (section 10, assumption 13), the fallback is Pi, also in the image,
with memory kept in plain files of our own.

**What we write:**

- **The runner:** a short script started by systemd on each wake. It pulls
  waiting chat messages from the relay, runs Hermes once in its one-shot
  mode, then encrypts and posts whatever the agent left in its outbox.
- **The tick prompt:** the agent's standing instructions (below).

**What we reuse:**

- **Hermes Agent:**
  - its agent loop and tools;
  - its memory: two short, size-capped files the agent curates itself, one
    of notes (`MEMORY.md`) and one modelling the user (`USER.md`), plus
    search over past sessions;
  - its built-in delegation to subagents, for example one per account to
    keep contexts small. Djinn adds no isolation between them;
  - its one-shot default of refusing dangerous shell commands.
- **Not used:** Hermes's messaging gateways and scheduler. The relay and the
  keykeeper do those jobs.
- **The Perimeter:** every integration. Gmail, Slack and GitHub are Perimeter
  connections. Hermes reaches them from its shell tool, through small
  wrapper scripts (for example around `gh`) that load the Perimeter's
  credential placeholders; the Perimeter swaps in the real secret on the way
  out. Connections that are MCP servers can instead be served locally by
  `perimeter mcp serve`. The Perimeter enforces read-only access, pins tool
  definitions, and keeps the audit log of everything the agent did.
- **Tinfoil Inference:** `kimi-k3-1-pro`, reached through the Perimeter as a
  custom OpenAI-compatible endpoint.

**State.** On the encrypted workspace:

```
/workspace/djinn/
  goals.md       what the user wants watched
  journal.md     what it looked at each tick and why it did or did not notify
  chat.jsonl     conversation history
  cursor.json    how far it has read in each account
  outbox/        replies and at most one notification, sent by the runner
  hermes/        Hermes's home (HERMES_HOME): MEMORY.md, USER.md, config,
                 and its session database
```

**Trade-off: Hermes over Pi.** We get memory, user modelling, delegation
and safer unattended defaults without writing them. The costs: a larger
harness to understand, and session history in a SQLite database, so not all
state is plain text.

**A tick.** The prompt tells the agent to:

1. Answer any waiting chat messages.
2. Read what is new in each connected account since the cursor.
3. Judge each new item against `goals.md` and its memory.
4. Before raising anything, re-read the source and confirm it says what it
   thinks it says.
5. Notify only if the user would be glad to be interrupted, and at most once
   a day. Everything else goes in the journal.
6. Update memory, the journal and the cursor.

The once-a-day limit is also enforced by the runner, which will not send a
second notification.

**Perimeter policy:**

| Connection | Access |
|---|---|
| Tinfoil Inference | Allow |
| Gmail, Slack, GitHub | Read only |
| Keykeeper service, `relay/` path prefix only | Allow |
| `network` (any host) | No access |
| `package-registries` | No access after setup |

**Trade-off: the Perimeter is the only guard.** There is no Djinn-specific
filter on what the agent sends. Text in an email or Slack message can steer
the agent, and the damage is bounded by policy alone: the agent cannot write
to any account and cannot reach the open internet. What remains is that it
could put content from one account into a search query sent to another.

## 8. Demo script (acceptance criteria)

| # | Step | Passes when |
|---|---|---|
| 1 | Onboard in the PWA from a clean browser and connect the three accounts | Bunker and Perimeter exist; goals are saved |
| 2 | Send a chat message while the Bunker is stopped | It wakes and replies |
| 3 | Close the PWA and the laptop; let cron fire | A push notification arrives on the phone, the chat has the message, and the Bunker is stopped again |
| 4 | Inspect Tinfoil's dashboard and the relay's queues as the operator | No goals, memory, chat or account content is visible |
| 5 | Sign a delegation for a different Bunker release | Keykeeper refuses to unlock |
| 6 | Let the delegation expire, or exhaust the daily budget | Keykeeper refuses to start |
| 7 | From inside the Bunker, call `enrol`, `delegate`, `arm` and `wake` | Perimeter refuses all four; only `relay/` paths go through |
| 8 | From inside the Bunker, attempt a Gmail send, a Slack post, a GitHub comment and a request to an arbitrary website | Perimeter refuses all four |
| 9 | Run 20 ticks with nothing new | Zero unprompted messages |
| 10 | Restart the keykeeper; send a message before signing in | The message is queued, and the agent does not wake |
| 11 | Sign in on a second device with the synced passkey and accept the re-arm prompt | The agent re-arms, wakes, and replies with its data intact |
| 12 | On a clean browser with no passkey, enter the recovery phrase | A new passkey is registered, a new phrase is shown, and the old phrase no longer works |

## 9. Threat model and known gaps

Protected against: the operator and host reading user data or keys; a
different Bunker release obtaining the workspace key; the agent writing to
an external account or reaching the open internet; a hijacked agent calling
the key endpoints.

Trusted: AMD/Intel hardware, Tinfoil's measured Bunker and Perimeter images,
the published keykeeper source, the user's authenticator and passkey sync
provider.

Known gaps:

- **The PWA is trusted on every load.** A malicious build could read chat in
  any session, and take the owner and workspace keys on the enrol, re-arm and
  connect-accounts screens. It could also raise a passkey prompt the user did
  not ask for: the authenticator shows the site, not the purpose.
- **The keykeeper is the Bunker's owner.** It holds the owner key, the
  workspace key and a Tinfoil API credential that can also delete Bunkers.
  The owner key also owns the Perimeter; Tinfoil has no narrower role to
  hand it.
- **The delegation is enforced by keykeeper code, not by cryptography.** The
  keys it holds do not expire by themselves. They live only in memory, a
  restart or a new keykeeper release drops them, and the keykeeper erases
  them when the delegation ends; but all of that is the published keykeeper
  doing as written, so the budget and expiry are as good as its source.
- **Software changes are announced, not gated.** The PWA records the
  keykeeper release it verified and the Bunker and Perimeter releases the
  keykeeper builds from. When any differs at the next sign-in it says so
  before asking for the passkey, with links to the release and the diff, and
  says which of those it checked itself (the keykeeper) and which it has on
  the keykeeper's word (the other two). It is the PWA telling the user, so
  it is only as trustworthy as the PWA.
- **The relay shares a process with the key store** (section 3).
- **A keykeeper reboot pauses every agent** until its user next signs in
  and re-arms. Accounts are kept; live keys are not.
- **Whoever can write the keykeeper's volume can alter accounts.** Its key
  is a Tinfoil-managed secret. Rewriting the stored state could lock a user
  out, spend their wake budget or expose message timing. It should not yield
  keys or chat, since none are stored, but that has not been tested
  adversarially. A keyserver the operator runs is the production path.
- **Rollback.** Tinfoil's docs say the host can roll back a Bunker's
  workspace and a Container's volume undetected. A replaced delegation that
  has not expired, or a removed passkey, could be revived this way.
- **The agent's software is not measured.** Attestation covers Tinfoil's
  image, not the runner and prompt installed on the workspace.
- **Prompt injection** is bounded only by Perimeter policy (section 7).
  Hermes refuses a list of dangerous shell commands when unattended, but
  that is a filter, not a sandbox.
- **Memory poisoning.** The agent writes its own memory files, so injected
  content can persist across ticks.
- **Operator sees metadata:** when the Bunker runs, message timing and sizes,
  and which services the Perimeter contacts. The push service sees
  notification timing.
- **Google, Slack and GitHub see the agent's API calls** to their own
  service.
- **A hijacked agent can spam the relay** and trigger wakes up to the
  delegation's budget.

## 10. Unverified assumptions

Checked in milestone 0 before anything else is built. The first three decide
whether the keykeeper is feasible. If they fail, the Bunker stays always on:
the PoC then proves the privacy claim without "woke up", and unattended
unlock becomes a written-up finding.

Keykeeper and Bunker:

1. A Bunker can be created, started, unlocked and stopped by a headless
   process. The docs list no such API endpoints, though the CLI can do it.
2. The Tinfoil CLI or SDK can run inside a Tinfoil Container with egress to
   Tinfoil's control plane.
3. An owner key and workspace key supplied by us are accepted when a Bunker
   is created.
4. A stopped Perimeter can be restarted headlessly too. If not, it stays on.
5. Bunker boot-to-ready time, and whether billing is per second or per hour.
6. Encrypted volumes (beta) work for the keykeeper Container.
7. The keykeeper's egress allowlist can include the push services alongside
   Tinfoil's control plane.

Perimeter:

8. A web page holding the owner key can open an owner session to a Perimeter
   and add connections, the way Tinfoil's own dashboard does.
9. The Gmail connection accepts a sign-in code obtained by our own OAuth
   client.
10. The Gmail, Slack and GitHub connections each distinguish reads from
    writes.
11. A custom API connection can be limited to one path prefix on the
    keykeeper's host.
12. Gmail, Slack and GitHub are readable from inside the Bunker through
    `perimeter mcp serve` or `perimeter run --connection <name>`, and
    Hermes loads tool servers in its one-shot mode.

Agent:

13. The Hermes Agent in the Bunker image runs one-shot with no network
    access beyond the Perimeter's connections: no update check or lazy
    install at startup. Its memory and delegation work in one-shot mode, and
    it accepts Tinfoil Inference as a custom endpoint.

Browser:

14. Tinfoil's JS SDK can verify a Container's attestation from a browser.
15. PRF output is available on the target browsers, is identical across
    devices for a synced passkey, and two inputs can be evaluated.
16. A derived Ed25519 key can be imported as non-extractable.
17. Web Push works from an installed PWA on the target phone.

### Milestone 0 results so far

Run on 2026-12-06 with CLI 0.19.29, Perimeter `v0.1.73` and Bunker `v0.1.51`,
under a dedicated Ed25519 owner key, with every command's input closed.

| Assumption | Result |
|---|---|
| 1. Headless lifecycle | **Holds**, with one manual step. Create, attest, unlock, stop and start all ran without a terminal. The exception is the Perimeter's first-run setup (pick connections, pick a network policy), which was done in its UI. Until it is done the Perimeter refuses the Bunker with "no connection serves this target". |
| 3. Our own owner key | **Holds** for the owner key (`--owner-public-key`). The storage keys are not ours: the CLI generates one 32-byte key each for the Perimeter and the Bunker on first unlock and writes them to `~/.tinfoil/resources/…/umk-*.json`. Whether those files can be written in advance with derived keys is untested. |
| 4. Headless Perimeter restart | **Holds.** Stop takes the Bunker down with it. Start from stopped took 41 s, then the Bunker 52 s, so a cold wake of both is about 1.5 minutes. |
| 5. Timings | Perimeter create 45 s. Bunker create 34 s. Bunker stop 5 s. Bunker start from stopped, including attestation and unlock, 48 s. A further attest and SSH profile takes 7 s. Billing granularity is still unknown. |
| 10. Reads and writes (GitHub only) | **Holds.** At "Read only", listing repositories, reading commits and `git clone` worked; creating an issue was refused by the Perimeter with a 403 naming the rule. |
| 12. Integrations from inside the Bunker (GitHub only) | **Holds through the shell, not MCP.** Egress is routed transparently, so `gh` and `curl` work without `perimeter run`. `perimeter mcp serve` offers nothing for an HTTP API connection. |
| 13. Hermes | **Holds.** Hermes Agent and Pi are both in the Bunker image (Nix profile, on the login shell's path only). With `HERMES_HOME` on the workspace and three `hermes config set` lines (provider `custom`, the Tinfoil base URL, `kimi-k3-1-pro`), `hermes chat -q … --oneshot -Q` ran with no terminal, starting in under a second with no install or update step. A simple run took 3 to 10 s. Memory written in one run was recalled in the next, and `delegate_task` returned a subagent's answer. |

Other findings:

- **The measured config is per user.** The owner public key is part of the
  Bunker's config, so its digest differs for every user. `bunker_release` in
  the delegation has to be that per-user digest, not a shared image tag.
- **The Perimeter has storage keys too**, and must be unlocked before the
  Bunker can be reached. The keykeeper holds both keys, and the recovery blob
  must contain both.
- **The workspace survives a stop.** A file written before the stop was there
  after the start. `/home` and `/nix` are on the workspace volume too.
- **Reaching the Bunker is two SSH hops**: a per-device key to the Perimeter,
  then the owner key to the Bunker, whose host key changes on every boot.
- **With the network policy set to reject**, a request to an unlisted host is
  reset, while package registries stay reachable when that option is left on.
- **The Bunker only ever sees placeholders.** `perimeter env` exports
  `TINFOIL_API_KEY`, `GH_TOKEN` and the like as `tfm_…` placeholders, and the
  Perimeter swaps in the real secret on the way out.
- **The inference connection needs an inference key.** Tinfoil Inference
  refuses admin keys, so the key that manages Bunkers and the key that pays
  for tokens are necessarily different.
- **Hermes strips credentials from its shell tool's environment**, including
  the placeholders, and `terminal.env_passthrough` did not change that. A
  wrapper script that runs `perimeter env` and then `gh` works. The runner
  should install one per integration.
- **The Perimeter's "Sign in with GitHub" cannot be narrowed.** It uses the
  GitHub CLI's OAuth app, which asks for full control of private repositories
  and inherits earlier organisation grants. Pasting a fine-grained token, as
  section 5 plans, is the way to scope it.
- The CLI adds an `Include` line to `~/.ssh/config` on `bunker start`, even
  with input closed. A keykeeper Container should run it with its own `HOME`.
- Creating anything needs an account balance of at least $20.

### What runs end to end today

On 2026-12-06 a conversation ran through the whole path: the PWA sealed a
message, the relay woke the keykeeper, the keykeeper started the Perimeter
and Bunker, checked the attested release against the signed delegation,
started the runner, and Hermes answered a question about the user's GitHub
through the Perimeter's read-only connection. A cold wake took about two
and a half minutes from message to first reply; a reply while awake took
10 to 40 seconds.

That run differs from this design in ways that matter:

- **The keykeeper is a local process**, not a Tinfoil Container, so nothing
  attests it and it is not always on.
- **The Bunker was adopted, not provisioned.** It is the milestone 0 Bunker,
  owned by a key file on the developer's machine, not by a key derived from
  the passkey. Its workspace is unlocked by the Tinfoil client's own storage
  keys.
- **The agent does not call the relay.** The keykeeper carries sealed
  messages to the runner over its SSH session to the Bunker. The runner
  sees ciphertext in and out, and the chat key.
- **The passkey was a software stand-in.** The WebAuthn path is written but
  has not been exercised with a real authenticator.
- Connections were added by hand in the Perimeter's own UI.

One more finding from that run: **stopping a Bunker does not flush its disk
cache.** Files written shortly before a stop came back empty. The keykeeper
now runs `sync` before stopping, and the runner writes its state through to
disk.

### Moving the keykeeper into a container: where it stands

The keykeeper is packaged for a Tinfoil Container: an image
(`ghcr.io/ahrussell/djinn`), a measured `tinfoil-config.yml`, and a signed
release (`v0.1.0`) published by Tinfoil's release workflow. The PWA has a
static build and is deployed behind an HTTPS hostname, which real passkeys
need. `deploy/README.md` has the steps.

Findings:

- **Custom containers need an organization**, and an organization admin
  key. With both, the keykeeper runs at
  `djinn-keykeeper.ahrussell.containers.tinfoil.dev`, and Tinfoil's client
  verifies it against the signed release.
- **Assumption 2 holds as far as it has been tested.** From inside the
  container the keykeeper created a Perimeter and a Bunker in the
  organization under an owner key made from a passkey-derived seed, read
  their status and stopped them (about 80 seconds).
- **A Bunker's and Perimeter's configs come from the account's private
  config registry.** The client accepts them only if that registry has been
  approved, so its id is in the measured container config.
- **The Tinfoil client keeps a Bunker's storage keys on the machine that
  first opens it**, and has no setting for where. The keykeeper's controller
  now has an enclave mode that gives each awake user a private home
  directory on memory-backed disk and keeps that state, between wakes, only
  as a vault sealed under the user's workspace key. The owner key file is
  written from the passkey-derived seed. So a keykeeper that is not armed
  for a user holds nothing that opens their Bunker. This is unit tested but
  runs against Tinfoil as far as provisioning.
- **The Perimeter's settings are reached through the keykeeper.** A new
  Perimeter needs a first-run setup (which connections, which network
  policy) before a Bunker behind it can be reached, and that is done in the
  Perimeter's own panel, which the Tinfoil client forwards over attested
  SSH with the owner key (`tinfoil perimeter open`). The client also makes
  a resource's storage keys the first time it opens it, and they cannot be
  recovered from the owner key. So exporting the owner key for a setup on
  the user's laptop would leave the storage keys on the laptop, where the
  keykeeper could never use them. Instead the keykeeper runs `perimeter
  open` in the user's sealed home and forwards the panel: the PWA asks for
  it (`POST /panel/<user>`, armed users only), gets a session token, and
  opens `https://<keykeeper>/app/#session=…`. `/app/` and `/api/` on the
  keykeeper are a plain pipe to that local panel; the Perimeter's API
  answers only to the session token. The panel closes after 20 minutes.
  The PWA does not show that panel by default. It has its own connectors
  screen, and the keykeeper speaks the Perimeter's API for it
  (`keykeeper/src/connectors.ts`, `/connectors/<user>/…`): read the
  catalogue (about 380 presets, served by the Perimeter itself), add or
  remove a connection, start a sign-in, and set whether the Bunker may
  reach hosts beyond its connections. First-run setup is done on first use
  with the network closed. A connection added this way is given default
  access `allow`, which is what lets the Bunker use it: checked with a real
  wake, where the Djinni's model call went out through a Tinfoil connection
  added from the PWA. This API is Tinfoil's own and undocumented; the code
  follows the panel shipped with Perimeter v0.1.73.
  Sign-ins come in three kinds. A device code (GitHub) is shown in the PWA
  and polled. A redirect returns to the keykeeper (`/connectors/return`),
  which hands the code to the Perimeter. Tinfoil's built-in Google client
  only returns to a loopback address, and the Perimeter refuses any other
  for it; only then is the return address replaced with the local panel's,
  so Google sends the browser to a `127.0.0.1` address that does not load,
  and the user pastes that address into the PWA (`POST
  /panel/<user>/sign-in`). No real provider approval has been run end to
  end: each was tested as far as the provider's sign-in page.
  Credentials typed there pass through the keykeeper enclave on their way
  to the Perimeter, and the page itself is loaded by an ordinary browser
  navigation, which the PWA's attestation check does not cover (the PWA has
  verified that host moments before, and TLS ends inside the enclave).
- **The whole wake path works against Tinfoil** once the Perimeter is set
  up: start, attestation of the Bunker through the Perimeter, SSH, the
  runner, and a reply from Hermes, from a local keykeeper and from the
  keykeeper's Linux image. The vault is sealed again after every step that
  can create client state (start, panel open, first attestation), because a
  storage key lost before it is sealed loses the workspace. A new Bunker's
  Hermes has no model, so unlock sets it to Tinfoil inference; that needs a
  Tinfoil connection (an inference key) added in the Perimeter panel.
- The container's state is memory only. A restart forgets enrolments,
  delegations and vaults. An encrypted volume is the fix; its key has to
  come from somewhere that is not Tinfoil, which is the same problem one
  level up.
- The PWA verifies the keykeeper before it sends anything. Each build is
  made for one keykeeper release (`DJINN_KEYKEEPER_RELEASE`, for example
  `ahrussell/djinn@v0.1.1`). On load it runs Tinfoil's JavaScript client
  (vendored in `pwa/vendor`, version 2.0.0-rc.7 because 1.4 cannot verify
  the TDX hosts containers run on), which checks the enclave's quote and
  the release's Sigstore record against that pin, and every later request
  goes through the client's encrypted transport to a key the quote vouches
  for. A keykeeper that is offline or runs any other release gets nothing.
  The build decides this, not the keykeeper's own `/config` answer. What
  it does not yet do: tell the user what was verified beyond one line in
  Details, or ask before a new release is trusted (a new pin arrives with
  a new build of the page, which the static host could swap; see "Showing
  attestation to the user" in section 12).

## 11. Cost estimate (one user, hourly wake)

Assumptions: 720 ticks a month, 5 minutes awake per tick, billing per second,
Perimeter sleeps with the Bunker, about 50,000 input and 3,000 output tokens
per tick. Prices from Tinfoil's pricing page.

| Item | Basis | Per month |
|---|---|---|
| Keykeeper container | 2 vCPU, 8 GB, always on at $0.20/hour | $146 |
| Agent Bunker | 60 hours at $0.32 | $19 |
| Perimeter | 60 hours at $0.14 | $8 |
| Workspace | 4 GB | under $1 |
| Inference, `kimi-k3-1-pro` | About $0.26 per tick | about $190 |
| **Total** | | **about $360** |

- **Inference is the largest per-user cost,** and the least certain: it
  scales with how much new text each tick reads.
- **The keykeeper is shared.** It is $146 for one user and close to zero per
  user at scale. Everything else is about $215.
- **If billing rounds up to the hour,** hourly wakes mean always on, and
  Bunker plus Perimeter cost $336.
- **If the Perimeter cannot sleep,** add about $94.
- **Chat** adds awake time on top; not estimated.

## 12. Open decisions

- **Language.** TypeScript throughout. The keykeeper, PWA and runner share
  the delegation and message-sealing code, and Tinfoil publishes a JS SDK
  for attestation.
- **Workspace size.** Recommendation: 4 GB. It cannot be resized later.
- **Showing attestation to the user.** To do once the end-to-end setup
  works; the interface is to be discussed. The PWA should show the user
  what it verified about each server (the keykeeper, their Perimeter and
  Bunker: which release, which measurement, when) rather than verify
  silently. When any of them changes in any way, the user should have to
  consent before their keys are sent to the new version. Today the
  delegation pins a Bunker release, and the keykeeper's release is pinned
  by the PWA build, so whoever serves the page chooses it; the device
  should remember the pin it last accepted and ask before moving.
- **Hosting for the PWA and the wake cron.** Any static host and any
  scheduler; neither is trusted with plaintext.

## 13. Milestones

| # | Deliverable | Proves |
|---|---|---|
| M0 | Bunker and Perimeter by hand; spikes on headless create, start, unlock and stop, on a browser owner session, and on Hermes installed in the Bunker and running one-shot with Perimeter connections | Assumptions 1 to 5, 8, 12, 13 |
| M1 | The agent: runner, tick prompt, three read-only connections, notify policy | Demo steps 8 and 9 |
| M2 | Keykeeper service: enrol, delegation checks, wake, timed stop, re-arm, relay module | Demo steps 3, 5, 6, 7, 10 |
| M3 | PWA: passkey onboarding, recovery phrase, account connection, chat, push notifications | Demo steps 1, 2, 4, 11, 12 |
