// Builds the PWA for static hosting: node pwa/build.ts [outDir]
//
// There is still no bundler. The output is the same module graph the dev
// server serves, with the types stripped ahead of time and each module
// renamed from .ts to .js, so any static host can serve it.
//
//   DJINN_KEYKEEPER_URL   origin of the keykeeper this build talks to. It is
//                         written into the page and into its CSP, so the page
//                         can reach that host and no other.
//   DJINN_KEYKEEPER_RELEASE  the keykeeper release this build trusts, for
//                         example ahrussell/djinn@v0.1.1. The page verifies
//                         the keykeeper's attestation against it before it
//                         sends anything. Required unless DJINN_UNATTESTED=1
//                         (a keykeeper that is not in an enclave).

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const out = resolve(process.argv[2] ?? join(root, "dist", "pwa"));
const keykeeper = process.env.DJINN_KEYKEEPER_URL;
if (!keykeeper || new URL(keykeeper).origin !== keykeeper) {
  console.error("Set DJINN_KEYKEEPER_URL to the keykeeper's origin, for example https://keykeeper.example.com");
  process.exit(1);
}
const release = process.env.DJINN_KEYKEEPER_RELEASE ?? "";
if (release ? !/^[\w.-]+\/[\w.-]+@(v[\w.-]+|sha256:[0-9a-f]{64})$/.test(release) : process.env.DJINN_UNATTESTED !== "1") {
  console.error("Set DJINN_KEYKEEPER_RELEASE to the release to trust, for example owner/repo@v1.2.3 (or DJINN_UNATTESTED=1 for a keykeeper outside an enclave)");
  process.exit(1);
}
const DEV_KEYKEEPER = "http://localhost:8787";
const DEV_RELEASE = '<meta name="djinn-keykeeper-release" content="" />';

rmSync(out, { recursive: true, force: true });
const written: string[] = [];
function emit(path: string, body: string | Uint8Array): void {
  const target = join(out, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
  written.push(path);
}

const html = readFileSync(join(root, "pwa/index.html"), "utf8");
if (html.split(DEV_KEYKEEPER).length !== 3) throw new Error("index.html should name the dev keykeeper exactly twice");
if (html.split(DEV_RELEASE).length !== 2) throw new Error("index.html should carry one empty release pin");
if (html.split('src="/src/app.ts"').length !== 2) throw new Error("index.html should load /src/app.ts once");
emit("index.html", html.replace('src="/src/app.ts"', 'src="/src/app.js"').replaceAll(DEV_KEYKEEPER, keykeeper).replace(DEV_RELEASE, DEV_RELEASE.replace('""', `"${release}"`)));

for (const file of ["styles.css", "how.html", "how.css", "manifest.webmanifest", "icon.svg", "favicon.svg"]) emit(file, readFileSync(join(root, "pwa", file)));
for (const file of readdirSync(join(root, "pwa/fonts")).filter((name) => name.endsWith(".woff2"))) emit(`fonts/${file}`, readFileSync(join(root, "pwa/fonts", file)));
emit("vendor/tinfoil.js", readFileSync(join(root, "pwa/vendor/tinfoil.js")));
for (const [dir, target] of [["pwa/src", "src"], ["shared", "shared"]] as const) {
  for (const file of readdirSync(join(root, dir))) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    // Emitted as .js, with imports pointed at the .js names, so any static
    // host serves them as JavaScript (GitHub Pages would serve .ts as video).
    const js = stripTypeScriptTypes(readFileSync(join(root, dir, file), "utf8")).replace(/((?:from|import)\s*\(?\s*["'])(\.{1,2}\/[^"']+)\.ts(["'])/g, "$1$2.js$3");
    emit(`${target}/${file.replace(/\.ts$/, ".js")}`, js);
  }
}

// The service worker's cache is named after the build, so a new build
// replaces the old shell instead of mixing with it.
const digest = createHash("sha256");
for (const path of written.sort()) digest.update(path).update(readFileSync(join(out, path)));
const build = digest.digest("hex").slice(0, 12);
emit("sw.js", readFileSync(join(root, "pwa/sw.js"), "utf8").replace("djinn-shell-v1", `djinn-shell-${build}`));
emit("build.txt", `${build}\n`);
console.log(`built ${written.length} files into ${out} (build ${build}, keykeeper ${keykeeper}, release ${release || "none"})`);
