// Development server for the PWA. Serves pwa/ and shared/ and strips the
// types from .ts files on the way out, so there is no build step: the
// browser loads the same sources the tests run.

import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

function resolve(pathname: string): string | null {
  const path = normalize(decodeURIComponent(pathname));
  if (path.includes("..")) return null;
  if (path === sep) return join(root, "pwa", "index.html");
  if (path.startsWith(`${sep}shared${sep}`)) return join(root, path);
  if (path.includes(`${sep}test${sep}`) || path === `${sep}serve.ts`) return null;
  return join(root, "pwa", path);
}

const port = Number(process.env.PORT ?? 5173);
createServer(async (req, res) => {
  const file = resolve(new URL(req.url ?? "/", "http://pwa").pathname);
  const type = file && TYPES[extname(file)];
  if (!file || !type || (req.method !== "GET" && req.method !== "HEAD")) {
    res.writeHead(404).end("not found");
    return;
  }
  try {
    const source = await readFile(file);
    const body = file.endsWith(".ts") ? stripTypeScriptTypes(source.toString("utf8")) : source;
    res.writeHead(200, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
    res.writeHead(missing ? 404 : 500).end(missing ? "not found" : (err as Error).message);
  }
}).listen(port, "127.0.0.1", () => console.log(`Djinn PWA on http://localhost:${port}`));
