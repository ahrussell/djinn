# Djinn

A proof of concept of a persistent personal agent whose operator cannot read
your data. The agent runs in a [Tinfoil](https://tinfoil.sh) Bunker behind a
Perimeter; the keys that open it come from your passkey and are released,
within limits you sign, to a small attested service called the keykeeper.

The design, its threat model and what has and has not been verified are in
[docs/design.md](docs/design.md).

| Part | Where | What it is |
|---|---|---|
| PWA | `pwa/` | Onboarding, unlock and chat. Derives every key in the browser. |
| Keykeeper | `keykeeper/` | Key release under a signed delegation, and a relay that only sees ciphertext. |
| Agent runner | `agent/` | Runs in the Bunker: opens messages, runs the agent, seals replies. |
| Shared | `shared/` | The crypto both sides use. |
| Deployment | `deploy/`, `Dockerfile`, `tinfoil-config.yml` | See [deploy/README.md](deploy/README.md). |

TypeScript throughout, run directly by Node 24, with no runtime dependencies.

```bash
npm install
npm test
npm run keykeeper   # stand-in Bunker with a canned agent, on :8787
npm run pwa         # http://localhost:5173
```

This is a proof of concept. It has not been reviewed, and the gaps listed in
the design document are real.

## License

Copyright (C) 2026 Andrew Russell.

This program is free software: you can redistribute it and/or modify it
under the terms of the [GNU Affero General Public License](LICENSE), version
3, as published by the Free Software Foundation. It comes with no warranty.
If you run a modified version as a network service, the license requires you
to offer its users the source.
