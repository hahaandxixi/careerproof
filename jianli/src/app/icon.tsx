import { readFile } from "node:fs/promises";
import path from "node:path";

export const dynamic = "force-static";
export const contentType = "image/svg+xml";
export const size = { width: 64, height: 64 };

// An SVG used as a browser icon cannot inherit the document's CSS variables.
// Inline its two palette declarations when Next generates the static asset.
export default async function Icon() {
  const palette = await readFile(path.join(process.cwd(), "src/app/styles/tokens.css"), "utf8");
  const colors = palette.match(/--(?:brand-icon-bg|slate-wash):\s*#[\da-f]{6};/gi) ?? [];
  if (colors.length !== 2) throw new Error("Missing browser icon palette");
  const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <style>:root { ${colors.join(" ")} }</style>
  <rect width="64" height="64" rx="14" fill="var(--brand-icon-bg)"/>
  <path d="M18 33.5L27.5 43L46 22" fill="none" stroke="var(--slate-wash)" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
  return new Response(icon, { headers: { "Content-Type": contentType } });
}
