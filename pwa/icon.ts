// Draws the two icons from the mark's still pose, as the header shows it. Run
// `node pwa/icon.ts` to rewrite them after changing the figure; a test fails
// while they disagree.
//
//   favicon.svg  the browser tab: the figure alone, no ground, filling the box.
//   icon.svg     the installed app: the figure on the sheet's paper, over the
//                lamp's field of dots.
//
// The proportions are the mark's own. Only the ink is heavier, because these
// are read small.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dotInk, edgeInk, EDGES, FIGURE_RADIUS, DOT, MAX_RADIUS, still } from "./src/hypercube.ts";

const BOX = 512;
const INK = "#004444";
/** The ink on a dark tab strip. */
const INK_DARK = "#7fd6cf";

function figure(scale: number, line: number, dot: number, cx = BOX / 2, cy = BOX / 2): string[] {
  const corners = still();
  const x = (value: number) => (cx + value * scale).toFixed(1);
  const y = (value: number) => (cy + value * scale).toFixed(1);
  const lines = EDGES.map(([a, b]) => {
    const [p, q] = [corners[a]!, corners[b]!];
    return `    <path d="M${x(p.x)} ${y(p.y)}L${x(q.x)} ${y(q.y)}" opacity="${edgeInk(p, q).toFixed(2)}"/>`;
  });
  const dots = corners.map((p) => `    <circle cx="${x(p.x)}" cy="${y(p.y)}" r="${dot}" opacity="${dotInk(p).toFixed(2)}"/>`);
  return [`  <g class="ink" fill="none" stroke="${INK}" stroke-width="${line}" stroke-linecap="round">`, ...lines, "  </g>", `  <g class="ink-fill" fill="${INK}">`, ...dots, "  </g>"];
}

/** The tab icon: the still figure grown to the edges of the box, on nothing. */
export function faviconSvg(): string {
  const line = 26;
  const dot = 30;
  const corners = still();
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const scale = (BOX - 2 * dot - 8) / Math.max(right - left, bottom - top);
  const cx = BOX / 2 - ((left + right) / 2) * scale;
  const cy = BOX / 2 - ((top + bottom) / 2) * scale;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${BOX} ${BOX}">`,
    `  <style>@media (prefers-color-scheme: dark) { .ink { stroke: ${INK_DARK} } .ink-fill { fill: ${INK_DARK} } }</style>`,
    ...figure(scale, line, dot, cx, cy),
    "</svg>",
    "",
  ].join("\n");
}

/** Room left around the figure, so a rounded or circular icon mask does not cut it. */
const INSET = 0.86;

/** The app icon: paper, the halftone field fading towards the edges, the figure. */
export function iconSvg(): string {
  const scale = (BOX * INSET * (FIGURE_RADIUS - DOT)) / MAX_RADIUS;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${BOX} ${BOX}">`,
    "  <defs>",
    `    <pattern id="dots" width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="12" cy="12" r="4.2" fill="${INK}"/></pattern>`,
    '    <radialGradient id="fade"><stop offset="0.35" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0.25"/></radialGradient>',
    `    <mask id="field"><rect width="${BOX}" height="${BOX}" fill="url(#fade)"/></mask>`,
    "  </defs>",
    `  <rect width="${BOX}" height="${BOX}" fill="#fcfcfa"/>`,
    `  <rect width="${BOX}" height="${BOX}" fill="url(#dots)" mask="url(#field)" opacity="0.22"/>`,
    ...figure(scale, 13, 17),
    "</svg>",
    "",
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL("./icon.svg", import.meta.url), iconSvg());
  writeFileSync(new URL("./favicon.svg", import.meta.url), faviconSvg());
  console.log("wrote pwa/icon.svg and pwa/favicon.svg");
}
