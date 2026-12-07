# Vendored: Tinfoil's verifying client

`tinfoil.js` is the browser entry of the npm package `tinfoil`, version
**2.0.0-rc.7** (Apache-2.0, https://github.com/tinfoilsh/tinfoil-js), bundled
into one ES module so the PWA can load it without a build step. Only
`EnclaveHTTPClient` is exported. `tinfoil.d.ts` is hand-written and covers
just what `pwa/src/attest.ts` calls.

It is a release candidate on purpose: 1.4.0 cannot verify an enclave on Intel
TDX, which is where Tinfoil runs the keykeeper's container.

To regenerate, in an empty directory:

```bash
npm install --ignore-scripts tinfoil@2.0.0-rc.7 esbuild
node node_modules/esbuild/install.js
printf 'export { EnclaveHTTPClient } from "tinfoil";\n' > entry.mjs
npx esbuild entry.mjs --bundle --format=esm --platform=browser --conditions=browser \
  --target=es2022 --minify --legal-comments=inline --outfile=tinfoil.js
```

The bundle has no `eval`, no WebAssembly and makes no requests of its own
beyond the enclave it is given, so the page's CSP needs nothing extra.
